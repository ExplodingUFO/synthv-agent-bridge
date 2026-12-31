// Only address the chosen Studio instance and its own AppKit file panel.
#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>
#import <sys/stat.h>
#import <unistd.h>

static id attr(id element, NSString *key) {
    CFTypeRef value = NULL;
    if (!element || AXUIElementCopyAttributeValue((__bridge AXUIElementRef)element,
        (__bridge CFStringRef)key, &value) != kAXErrorSuccess) return nil;
    return CFBridgingRelease(value);
}

static BOOL perform(id element, CFStringRef action) {
    return element && AXUIElementPerformAction((__bridge AXUIElementRef)element, action) == kAXErrorSuccess;
}

static BOOL equal(NSString *a, NSString *b) {
    return [a.precomposedStringWithCanonicalMapping isEqual:b.precomposedStringWithCanonicalMapping];
}

static BOOL setText(id field, NSString *text) {
    return field && AXUIElementSetAttributeValue((__bridge AXUIElementRef)field, kAXValueAttribute,
        (__bridge CFStringRef)text) == kAXErrorSuccess && equal(attr(field, @"AXValue"), text);
}

static id poll(id (^read)(void)) {
    double end = NSProcessInfo.processInfo.systemUptime + 1.5;
    do {
        id result = read();
        if (result) return result;
        usleep(35000);
    } while (NSProcessInfo.processInfo.systemUptime < end);
    return nil;
}

// Stay out of directory listings and the Recent Projects menu.
static id control(id element, NSString *identifier, int depth) {
    if ([attr(element, @"AXIdentifier") isEqual:identifier]) return element;
    if (!depth || ![@[@"AXWindow", @"AXSheet", @"AXSplitGroup", @"AXGroup"]
        containsObject:attr(element, @"AXRole")]) return nil;
    for (id child in attr(element, @"AXChildren")) {
        id result = control(child, identifier, depth - 1);
        if (result) return result;
    }
    return nil;
}

static NSDictionary *commands(id app) {
    NSMutableDictionary *found = [NSMutableDictionary dictionary];
    for (id parent in attr(attr(app, @"AXMenuBar"), @"AXChildren")) {
        for (id menu in attr(parent, @"AXChildren")) {
            NSMutableDictionary *items = [NSMutableDictionary dictionary];
            for (id item in attr(menu, @"AXChildren")) {
                NSString *key = attr(item, @"AXMenuItemCmdChar");
                if (![@[@"N", @"O", @"S"] containsObject:key]) continue;
                NSNumber *mods = attr(item, @"AXMenuItemCmdModifiers");
                NSString *name = [mods isEqual:@0] ? @{@"N":@"new", @"O":@"open", @"S":@"save"}[key]
                    : ([mods isEqual:@1] && [key isEqual:@"S"] ? @"saveAs" : nil);
                if (!name || ![attr(item, @"AXEnabled") boolValue]) continue;
                if (items[name]) return @{};
                items[name] = item;
            }
            if (items[@"new"] && items[@"open"]) {
                if (found.count) return @{};
                [found addEntriesFromDictionary:items];
                // Studio has no Close Document command. Never close the application window.
                found[@"close"] = items[@"new"];
            }
        }
    }
    return found;
}

static BOOL document(id window) {
    return [attr(window, @"AXTitle") hasPrefix:@"Synthesizer V Studio 2 Pro - "];
}

static BOOL blocked(id app, id window) {
    if (!document(window) || [attr(window, @"AXSheets") count]) return YES;
    for (id other in attr(app, @"AXWindows")) {
        if ([other isEqual:window]) continue;
        if ([attr(other, @"AXModal") boolValue] || [attr(other, @"AXTitle") length]) return YES;
    }
    return NO;
}

static pid_t panelService(id panel) {
    for (id group in attr(panel, @"AXChildren")) {
        if (![attr(group, @"AXRole") isEqual:@"AXSplitGroup"]) continue;
        for (id splitter in attr(group, @"AXChildren")) {
            if (![attr(splitter, @"AXRole") isEqual:@"AXSplitter"]) continue;
            pid_t pid = 0;
            AXUIElementGetPid((__bridge AXUIElementRef)splitter, &pid);
            if (pid > 0 && [[NSRunningApplication runningApplicationWithProcessIdentifier:pid].bundleIdentifier
                isEqual:@"com.apple.appkit.xpc.openAndSavePanelService"]) return pid;
        }
    }
    return 0;
}

// The XPC service handles Go to Folder. Never post to the global event stream.
static BOOL panelKey(id app, id panel, pid_t pid, CGKeyCode key, CGEventFlags flags) {
    id target = key == 36 ? control(panel, @"GoToWindow", 2) : panel;
    if (!pid || panelService(panel) != pid || ![attr(app, @"AXMainWindow") isEqual:panel] ||
        ![attr(app, @"AXFocusedWindow") isEqual:target]) return NO;
    for (int i = 0; i < 2; i++) {
        CGEventRef event = CGEventCreateKeyboardEvent(NULL, key, i == 0);
        if (!event) return NO;
        CGEventSetFlags(event, flags);
        CGEventPostToPid(pid, event);
        CFRelease(event);
    }
    return YES;
}

static BOOL goTo(id app, id panel, NSString *path) {
    pid_t pid = panelService(panel);
    if (!panelKey(app, panel, pid, 5, kCGEventFlagMaskCommand | kCGEventFlagMaskShift)) return NO;
    id sheet = poll(^id{ return control(panel, @"GoToWindow", 2); });
    id field = control(sheet, @"PathTextField", 3);
    if (!field || !setText(field, path)) return NO;
    usleep(220000); // AppKit resolves the path asynchronously.
    id ready = poll(^id{
        if (![attr(app, @"AXFocusedWindow") isEqual:sheet] ||
            ![attr(field, @"AXFocused") boolValue]) return nil;
        return equal(attr(field, @"AXValue"), path) ? field : nil;
    });
    if (!ready || ![control(panel, @"GoToWindow", 2) isEqual:sheet] ||
        !panelKey(app, panel, pid, 36, 0)) return NO;
    return poll(^id{ return control(panel, @"GoToWindow", 2) ? nil : panel; }) != nil;
}

// The system panel can localize standard folder names even when this
// command-line helper has no localized application bundle of its own.
static BOOL matchesFolderName(NSString *label, NSString *directory) {
    NSFileManager *fs = NSFileManager.defaultManager;
    if (equal(label, [fs displayNameAtPath:directory])) return YES;
    if (![fs fileExistsAtPath:[directory stringByAppendingPathComponent:@".localized"]]) return NO;
    NSBundle *names = [NSBundle bundleWithPath:@"/System/Library/CoreServices/SystemFolderLocalizations"];
    if (!names.localizations.count) return NO;
    NSString *locale = [NSBundle preferredLocalizationsFromArray:names.localizations
        forPreferences:NSLocale.preferredLanguages].firstObject;
    NSString *resource = [names pathForResource:locale ofType:@"lproj"];
    if (!resource) return NO;
    NSBundle *bundle = [NSBundle bundleWithPath:resource];
    return equal(label, [bundle localizedStringForKey:directory.lastPathComponent value:nil
        table:@"SystemFolderLocalizations"]);
}

static BOOL folderMatches(id panel, NSString *directory) {
    id popup = control(panel, @"where popup", 4);
    if (!matchesFolderName(attr(popup, @"AXValue"), directory) ||
        !perform(popup, kAXPressAction)) return NO;
    id menu = poll(^id{ return [attr(popup, @"AXChildren") firstObject]; });
    BOOL matched = NO;
    for (id item in attr(menu, @"AXChildren")) {
        if (![attr(item, @"AXIdentifier") isEqual:@"retargetFromMenuItem:"]) break;
        NSString *label = attr(item, @"AXTitle");
        if (!matchesFolderName(label, directory)) break;
        if ([directory isEqual:@"/"]) { matched = YES; break; }
        directory = directory.stringByDeletingLastPathComponent;
    }
    return perform(menu, kAXCancelAction) && matched;
}

// Send the document URL to the already verified Studio PID. Launch Services
// could redirect an open request to another running instance. A successful
// send only means dispatched. The Bridge must still verify the full path.
static OSStatus openDocument(pid_t pid, NSString *file) {
    NSAppleEventDescriptor *target = [NSAppleEventDescriptor descriptorWithProcessIdentifier:pid];
    NSAppleEventDescriptor *event = [NSAppleEventDescriptor appleEventWithEventClass:kCoreEventClass
        eventID:kAEOpenDocuments targetDescriptor:target returnID:kAutoGenerateReturnID transactionID:kAnyTransactionID];
    NSAppleEventDescriptor *documents = [NSAppleEventDescriptor listDescriptor];
    [documents insertDescriptor:[NSAppleEventDescriptor descriptorWithFileURL:[NSURL fileURLWithPath:file]] atIndex:1];
    [event setParamDescriptor:documents forKeyword:keyDirectObject];
    return AESendMessage(event.aeDesc, NULL, kAENoReply | kAENeverInteract | kAEDontRecord, kAEDefaultTimeout);
}

static BOOL saveCopy(NSRunningApplication *process, id app, NSString *file) {
    id panel = poll(^id{
        id window = attr(app, @"AXMainWindow");
        return [attr(window, @"AXIdentifier") isEqual:@"save-panel"] ? window : nil;
    });
    if (!panel) return NO;
    if (![attr(app, @"AXFrontmost") boolValue]) [process activateWithOptions:0];
    if (!poll(^id{ return [attr(app, @"AXFocusedWindow") isEqual:panel] ? panel : nil; })) return NO;
    NSString *folder = file.stringByDeletingLastPathComponent;
    if (!folderMatches(panel, folder)) {
        if (!goTo(app, panel, [folder stringByAppendingString:@"/"]) ||
            !folderMatches(panel, folder)) return NO;
    }
    id field = control(panel, @"saveAsNameTextField", 4);
    if (!setText(field, file.lastPathComponent)) return NO;
    id button = poll(^id{
        id candidate = control(panel, @"OKButton", 4);
        if (![attr(app, @"AXFocusedWindow") isEqual:panel] ||
            ![attr(candidate, @"AXEnabled") boolValue] || [attr(panel, @"AXSheets") count]) return nil;
        return candidate;
    });
    struct stat entry;
    if (!button || ![attr(app, @"AXMainWindow") isEqual:panel] ||
        !equal(attr(field, @"AXValue"), file.lastPathComponent) ||
        lstat(file.fileSystemRepresentation, &entry) == 0 || errno != ENOENT) return NO;
    return perform(button, kAXPressAction);
}

static NSDictionary *failure(NSString *code, BOOL triggered) {
    return @{@"ok":@NO, @"triggered":@(triggered), @"code":code};
}

static NSDictionary *run(NSDictionary *request) {
    NSString *operation = request[@"operation"], *file = request[@"filePath"];
    BOOL inspect = [operation isEqual:@"inspect"], saveAs = [operation isEqual:@"saveAs"];
    BOOL fileAction = saveAs || [operation isEqual:@"open"];
    if (![@[@"inspect", @"open", @"save", @"saveAs", @"new", @"close"] containsObject:operation] ||
        (!inspect && (!request[@"pid"] || !request[@"expectedTitle"])) ||
        (fileAction && (![file isKindOfClass:NSString.class] || !file.isAbsolutePath ||
        ![file.pathExtension.lowercaseString isEqual:@"svp"] || [file hasPrefix:@"//"])))
        return failure(@"INVALID_ARGUMENT", NO);
    if (!AXIsProcessTrusted()) return failure(@"PROJECT_DRIVER_UNAVAILABLE", NO);
    NSRunningApplication *process = nil;
    for (NSRunningApplication *item in [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.dreamtonics.svstudio2.pro"]) {
        if (request[@"pid"] && ![request[@"pid"] isEqual:@(item.processIdentifier)]) continue;
        if (process) return failure(@"PROJECT_TARGET_MISMATCH", NO);
        process = item;
    }
    if (!process) return failure(@"PROJECT_DRIVER_UNAVAILABLE", NO);
    pid_t pid = process.processIdentifier;
    id app = CFBridgingRelease(AXUIElementCreateApplication(pid));
    AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)app, 1);
    id window = attr(app, @"AXMainWindow");
    if (!document(window)) return failure(@"PROJECT_DIALOG_PENDING", NO);
    NSString *title = attr(window, @"AXTitle");
    BOOL modal = blocked(app, window);
    BOOL dirty = [title hasSuffix:@"*"] || [attr(window, @"AXEdited") boolValue];
    NSDictionary *items = modal ? @{} : commands(app);
    if (!inspect) {
        if (modal) return failure(@"PROJECT_DIALOG_PENDING", NO);
        if (!items[operation]) return failure(@"PROJECT_DRIVER_UNAVAILABLE", NO);
        if ((dirty && !saveAs && ![operation isEqual:@"save"]) ||
            ![title isEqual:request[@"expectedTitle"]] || ![attr(window, @"AXTitle") isEqual:title] ||
            ![attr(app, @"AXMainWindow") isEqual:window]) return failure(@"PROJECT_TARGET_MISMATCH", NO);
        if ([operation isEqual:@"open"]) {
            struct stat entry;
            if (lstat(file.fileSystemRepresentation, &entry) != 0 || !S_ISREG(entry.st_mode))
                return failure(@"INVALID_ARGUMENT", NO);
            OSStatus status = openDocument(pid, file);
            if (status == errAEEventNotPermitted) return failure(@"PROJECT_DRIVER_UNAVAILABLE", NO);
            if (status != noErr) return failure(@"PROJECT_ACTION_FAILED", YES);
        } else {
            if (!perform(items[operation], kAXPressAction)) return failure(@"PROJECT_ACTION_FAILED", YES);
            if (saveAs && !saveCopy(process, app, file)) return failure(@"PROJECT_DIALOG_PENDING", YES);
        }
        id after = poll(^id{
            id candidate = attr(app, @"AXMainWindow");
            return document(candidate) && !blocked(app, candidate) ? candidate : nil;
        });
        if (!after) return failure(@"PROJECT_DIALOG_PENDING", YES);
        title = attr(after, @"AXTitle");
        dirty = [title hasSuffix:@"*"] || [attr(after, @"AXEdited") boolValue];
    }
    if (!title.length) return failure(@"PROJECT_TARGET_MISMATCH", !inspect);
    return @{@"ok":@YES, @"triggered":(inspect ? @NO : @YES), @"pid":@(pid), @"title":title,
        @"dirty":@(dirty), @"modal":@(modal), @"capabilities":items.allKeys};
}

int main(void) {
    @autoreleasepool {
        NSData *input = NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
        id request = [NSJSONSerialization JSONObjectWithData:input options:0 error:nil];
        NSDictionary *reply = [request isKindOfClass:NSDictionary.class] ? run(request) : failure(@"INVALID_ARGUMENT", NO);
        [NSFileHandle.fileHandleWithStandardOutput writeData:[NSJSONSerialization dataWithJSONObject:reply options:0 error:nil]];
    }
    return 0;
}
