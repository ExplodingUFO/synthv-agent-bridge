// Read one request on stdin. Only the Render Panel's name and export button
// can be changed. No focus changes, synthesized keystrokes or AX prompts.
#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>

static id attribute(id element, NSString *key) {
    CFTypeRef result = NULL;
    if (!element || AXUIElementCopyAttributeValue((__bridge AXUIElementRef)element,
        (__bridge CFStringRef)key, &result) != kAXErrorSuccess) return nil;
    return CFBridgingRelease(result);
}

static NSDictionary *failure(NSString *code, BOOL triggered) {
    return @{@"ok": @NO, @"triggered": @(triggered), @"code": code};
}

static BOOL projectMatches(id app, id window, NSString *filename) {
    if (!window || ![window isEqual:attribute(app, @"AXMainWindow")]) return NO;
    NSString *title = [attribute(window, @"AXTitle") precomposedStringWithCanonicalMapping];
    NSString *suffix = [@" - " stringByAppendingString:filename.precomposedStringWithCanonicalMapping];
    return [title hasSuffix:suffix] || [title hasSuffix:[suffix stringByAppendingString:@"*"]];
}

static BOOL folderMatches(id field, NSString *folder) {
    NSString *text = attribute(field, @"AXValue");
    return [text isKindOfClass:NSString.class] && text.isAbsolutePath &&
        [text.stringByStandardizingPath.precomposedStringWithCanonicalMapping
            isEqual:folder.stringByStandardizingPath.precomposedStringWithCanonicalMapping];
}

static BOOL isExportButton(id element) {
    NSString *label = attribute(element, @"AXTitle");
    // Use the native control's accessible name, never a coordinate or index.
    return [label isKindOfClass:NSString.class] &&
        [@[@"bounce to files", @"导出为文件", @"匯出為檔案", @"ファイルに出力"]
            containsObject:label.lowercaseString];
}

static NSDictionary *run(NSDictionary *request) {
    NSString *project = request[@"projectFile"], *folder = request[@"folder"];
    NSString *prefix = request[@"prefix"], *mode = request[@"mode"];
    if (![project isKindOfClass:NSString.class] || !project.isAbsolutePath ||
        ![folder isKindOfClass:NSString.class] || !folder.isAbsolutePath ||
        ![prefix isKindOfClass:NSString.class] || prefix.length == 0 || prefix.length > 80 ||
        [prefix rangeOfCharacterFromSet:NSCharacterSet.alphanumericCharacterSet.invertedSet].location != NSNotFound ||
        (![@"inspect" isEqual:mode] && ![@"render" isEqual:mode]))
        return failure(@"INVALID_ARGUMENT", NO);
    NSArray *apps = [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.dreamtonics.svstudio2.pro"];
    if (apps.count != 1 || !AXIsProcessTrusted()) return failure(@"RENDER_DRIVER_UNAVAILABLE", NO);
    id app = CFBridgingRelease(AXUIElementCreateApplication([apps[0] processIdentifier]));
    AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)app, 2.0);
    id window = attribute(app, @"AXMainWindow");
    NSString *filename = project.lastPathComponent;
    if (!projectMatches(app, window, filename)) return failure(@"RENDER_TARGET_MISMATCH", NO);

    id directory = nil, name = nil, button = nil;
    NSMutableArray *toggles = [NSMutableArray array];
    for (id item in attribute(window, @"AXChildren")) {
        NSString *role = attribute(item, @"AXRole");
        if ([role isEqual:@"AXTextArea"] || [role isEqual:@"AXTextField"]) {
            if (folderMatches(item, folder)) {
                if (directory) return failure(@"RENDER_TARGET_MISMATCH", NO);
                directory = item;
            } else if (directory && !button) {
                if (name) return failure(@"RENDER_PANEL_UNAVAILABLE", NO);
                name = item;
            }
        } else if ([role isEqual:@"AXButton"] && isExportButton(item)) {
            if (button || !directory || !name) return failure(@"RENDER_TARGET_MISMATCH", NO);
            button = item;
        } else if ([role isEqual:@"AXCheckBox"] && name && !button) {
            [toggles addObject:item];
        }
    }
    if (!button || toggles.count != 2 || ![attribute(button, @"AXEnabled") boolValue])
        return failure(@"RENDER_PANEL_UNAVAILABLE", NO);
    id gain = attribute(toggles[0], @"AXValue"), effects = attribute(toggles[1], @"AXValue");
    BOOL render = [mode isEqual:@"render"];
    if (render) {
        if (!projectMatches(app, window, filename) || !folderMatches(directory, folder))
            return failure(@"RENDER_TARGET_MISMATCH", NO);
        AXError set = AXUIElementSetAttributeValue((__bridge AXUIElementRef)name,
            kAXValueAttribute, (__bridge CFStringRef)prefix);
        if (set != kAXErrorSuccess || ![prefix isEqual:attribute(name, @"AXValue")] ||
            !projectMatches(app, window, filename) || !folderMatches(directory, folder) ||
            !isExportButton(button) || ![attribute(button, @"AXEnabled") boolValue])
            return failure(@"RENDER_TARGET_MISMATCH", NO);
        // A timed-out press can still have reached the host. Do not retry it.
        if (AXUIElementPerformAction((__bridge AXUIElementRef)button, kAXPressAction) != kAXErrorSuccess)
            return failure(@"RENDER_TRIGGER_FAILED", YES);
    }
    return @{@"ok": @YES, @"triggered": @(render),
        @"bypassGain": gain ? @([gain boolValue]) : NSNull.null,
        @"bypassEffects": effects ? @([effects boolValue]) : NSNull.null};
}

int main(void) {
    @autoreleasepool {
        NSData *input = [NSFileHandle.fileHandleWithStandardInput readDataToEndOfFile];
        id request = [NSJSONSerialization JSONObjectWithData:input options:0 error:nil];
        NSDictionary *response = [request isKindOfClass:NSDictionary.class] ?
            run(request) : failure(@"INVALID_ARGUMENT", NO);
        NSData *json = [NSJSONSerialization dataWithJSONObject:response options:0 error:nil];
        [NSFileHandle.fileHandleWithStandardOutput writeData:json];
    }
    return 0;
}
