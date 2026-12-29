-- Loaded as BRIDGE_SCRIPT by the existing smoke host. Exercise the same
-- dispatcher as transaction steps, without exporting test hooks in production.
local path = "synthv/SynthVAgentBridge.lua"
local file = assert(io.open(path, "rb"))
local source = file:read("*a")
file:close()
local json, call = assert(load(source .. "\nreturn json, invokeActionHandler", "@" .. path))()
local project = SV:getProject()
local group = project.tracks[1].refs[1].group
local suites = {}

local function counter(object, name)
    local original = object[name]
    local count = 0
    object[name] = function(...)
        count = count + 1
        return original(...)
    end
    return function()
        local result = count
        count = 0
        return result
    end
end

local function populate(count)
    -- Build the sorted fixture directly to avoid repeated mock addNote sorting.
    for i = 1, count do
        local note = SV:create("Note")
        note.onset = (i - 1) * SV.QUARTER
        note.parent = group
        group.notes[i] = note
    end
end

function suites.collections()
    local trackReads = counter(project, "getTrack")
    local libraryReads = counter(project, "getNoteGroup")
    local referenceReads = {}
    for trackIndex = 1, 16 do
        if trackIndex > 1 then project:addTrack(SV:create("Track")) end
        local track = project.tracks[trackIndex]
        referenceReads[trackIndex] = counter(track, "getGroupReference")
        for _ = 1, 16 do
            local target = SV:create("NoteGroup")
            local id = project:addNoteGroup(target)
            local reference = SV:create("NoteGroupReference")
            -- Group 1 occurs twice. Group 17 is unused and 18 has only audio.
            reference:setTarget(id == 17 and project.groups[1] or target)
            reference.instrumental = id == 18
            reference:setTimeOffset(id * 10)
            reference:setPitchOffset(trackIndex)
            track:addGroupReference(reference)
        end
    end
    local function references()
        local count = 0
        for _, reads in ipairs(referenceReads) do count = count + reads() end
        return count
    end

    assert(json.encode(call("list_tracks", {countOnly = true})) == '{"trackCount":16}')
    assert(json.encode(call("list_note_groups", {countOnly = true})) == '{"groupCount":256}')
    assert(trackReads() == 0 and references() == 0 and libraryReads() == 0)

    local track = call("list_tracks", {limit = 1}).tracks[1]
    assert(track.mainGroupUuid == group.uuid and track.fingerprint == "main-group:" .. group.uuid)
    assert(track.groupCount == 17 and trackReads() == 1 and references() == 17)

    local latePosition = counter(project.tracks[2].refs[2], "getTimeOffset")
    local unused = project.groups[17]
    for _ = 1, 16 do unused:addNote(SV:create("Note")) end
    local uuidReads = counter(unused, "getUUID")
    local page = call("list_note_groups", {})
    assert(#page.groups == 128 and page.page.nextOffset == 128)
    assert(trackReads() == 16 and references() == 272 and libraryReads() == 128)
    assert(page.groups[1].referenceCount == 2 and page.groups[1].references == nil)
    assert(page.groups[17].referenceCount == 0 and page.groups[18].referenceCount == 0)
    assert(page.groups[17].noteCount == 16 and uuidReads() <= 2)
    assert(page.referencePage == nil and latePosition() == 0)

    local first = call("list_note_groups", {limit = 2, includeReferences = true, referenceLimit = 1})
    assert(first.referencePage.totalCount == 3 and first.referencePage.returnedCount == 1)
    assert(first.referencePage.nextOffset == 1 and first.referencePage.hasMore)
    assert(first.groups[1].referencesTruncated and first.groups[2].referencesTruncated)
    assert(first.groups[1].references[1].trackIndex == 1 and #first.groups[2].references == 0)
    assert(latePosition() == 0 and references() == 272)
    local last = call("list_note_groups", {
        limit = 2, includeReferences = true, referenceOffset = first.referencePage.nextOffset,
        referenceLimit = 2
    })
    local position = last.groups[1].references[1]
    assert(position.trackIndex == 2 and position.groupIndex == 2)
    assert(position.timeOffset == 170 and position.pitchOffset == 2 and position.onset == 170)
    assert(latePosition() == 1 and references() == 272)
    assert(last.groups[1].referencesTruncated and not last.groups[2].referencesTruncated)
    assert(last.groups[2].references[1].groupIndex == 3 and last.groups[1].referenceCount == 2)
    assert(last.referencePage.nextOffset == json.null and not last.referencePage.hasMore)
    assert(last.referencePage.returnedCount == 2 and last.hasMore)

    local empty = call("list_note_groups", {offset = 256, includeReferences = true})
    assert(empty.referencePage.totalCount == 0 and references() == 0)
    local past = call("list_note_groups", {limit = 2, includeReferences = true, referenceOffset = 4})
    assert(past.referencePage.totalCount == 3 and past.referencePage.returnedCount == 0)
    assert(not past.referencePage.hasMore and past.referencePage.nextOffset == json.null)
    assert(past.groups[1].referencesTruncated and latePosition() == 0)
    local ok, err = pcall(call, "list_note_groups", {includeReferences = true, referenceLimit = 1001})
    assert(not ok and err.code == "INVALID_ARGUMENT")
end

function suites.ranges()
    populate(4096)
    local reads = counter(group, "getNote")
    local query = {
        trackIndex = 1, rangeMatch = "onset", startSeconds = 0, endSeconds = 2048,
        limit = 64, responseMode = "compact", includeComputedPhonemes = false
    }
    for offset = 0, 4096 - 64, 64 do
        query.offset = offset
        local page = call("get_note_phoneme_data", query)
        assert(page.scannedNoteCount == reads() and page.scannedNoteCount <= 90)
        assert(page.matchedNoteCount == 4096 and page.returnedNoteCount == 64)
        assert(page.notes[1].noteIndex == offset + 1 and page.hasMore == (offset + 64 < 4096))
    end
    query.offset = 4096
    local empty = call("get_note_phoneme_data", query)
    assert(empty.matchedNoteCount == 4096 and #empty.notes == 0 and not empty.hasMore)
    assert(empty.scannedNoteCount == reads() and empty.scannedNoteCount <= 26)

    query.rangeMatch = "overlap"
    for offset = 0, 4096 - 64, 64 do
        query.offset = offset
        local page = call("get_note_phoneme_data", query)
        assert(page.scannedNoteCount == reads() and page.scannedNoteCount <= 90)
        assert(page.matchedNoteCount == 4096 and page.notes[1].noteIndex == offset + 1)
    end
    query.rangeMatch = "onset"

    -- A long sustain plus a tie at the exact boundary of a shifted reference.
    project.tracks[1].refs[1].timeOffset = SV.QUARTER
    group.notes[1].duration = 8 * SV.QUARTER
    group.notes[3].onset = group.notes[2].onset
    query.startSeconds, query.endSeconds, query.offset = 1, 1, 0
    local tied = call("get_note_phoneme_data", query)
    assert(tied.matchedNoteCount == 2 and tied.notes[1].noteIndex == 2 and tied.notes[2].noteIndex == 3)
    query.noteIndices = json.array({3, 1, 2, 3})
    query.offset, query.limit = 1, 1
    local indexed = call("get_note_phoneme_data", query)
    assert(indexed.matchedNoteCount == 2 and indexed.notes[1].noteIndex == 3 and not indexed.hasMore)
    query.rangeMatch, query.offset = "overlap", 0
    local overlap = call("get_note_phoneme_data", query)
    assert(overlap.matchedNoteCount == 3 and overlap.notes[1].noteIndex == 1)
    for page = 1, 3 do
        query.offset = page
        local more = call("get_note_phoneme_data", query)
        assert(more.matchedNoteCount == 3 and more.hasMore == (page < 2))
        if page < 3 then assert(more.notes[1].noteIndex == page + 1)
        else assert(#more.notes == 0) end
    end
    reads()

    local multi = {
        trackIndex = 1, rangeMatch = "onset", includeComputedPhonemes = false,
        include = json.array({"notes", "diagnostics"}),
        ranges = json.array({
            {startSeconds = 2048, endSeconds = 2048},
            {startSeconds = 0.5, endSeconds = 1},
            {startSeconds = 0.75, endSeconds = 0.75},
            {startSeconds = 1, endSeconds = 1}
        })
    }
    local result = call("get_phrase_context", multi)
    assert(result.scannedNoteCount == reads() and result.scannedNoteCount <= 4 * 26 + 4)
    assert(#result.notes == 4 and result.notes[1].noteIndex == 1 and result.notes[4].noteIndex == 4096)
    assert(json.encode(result.ranges[2].noteIndices) == "[1,2,3]")
    assert(#result.ranges[3].noteIndices == 0 and json.encode(result.ranges[4].noteIndices) == "[2,3]")
    multi.rangeMatch = "overlap"
    assert(call("get_phrase_context", multi).ranges[3].noteIndices[1] == 1)
    multi.rangeMatch, multi.ranges[1].startSeconds = "onset", 0
    local ok, err = pcall(call, "get_phrase_context", multi)
    assert(not ok and err.code == "RANGE_RESULT_LIMIT_EXCEEDED")
end

function suites.edits()
    populate(4096)
    local reads = counter(group, "getNote")
    local function edit(index, changes)
        local data = call("get_note_phoneme_data", {
            trackIndex = 1, offset = index - 1, limit = 1,
            responseMode = "compact", includeComputedPhonemes = false
        })
        return {noteIndex = index, fingerprint = data.notes[1].fingerprint, changes = changes}
    end
    local function run(...)
        reads()
        return call("edit_notes", {trackIndex = 1, edits = json.array({...})})
    end

    local stale = edit(1, {pitch = 61})
    stale.fingerprint = "stale"
    local ok, err = pcall(run, stale)
    assert(not ok and err.code == "STALE_NOTE" and reads() == 1 and project.undo == 0)
    ok, err = pcall(run, edit(2, {pitch = 61}), stale)
    assert(not ok and err.code == "STALE_NOTE" and reads() == 2)
    assert(project.undo == 0 and group.notes[2].pitch == 60)

    local same = run(edit(1, {pitch = 60}))
    assert(same.changedCount == 0 and same.editedCount == 0 and same.verified and #same.notes == 0)
    assert(same.undoRecordCount == 0 and project.undo == 0 and reads() == 1)
    local changed = run(edit(1, {pitch = 61}), edit(4096, {pitch = 60}))
    assert(changed.changedCount == 1 and changed.editedCount == 1 and changed.verified)
    assert(changed.undoRecordCount == 1 and project.undo == 1 and reads() <= 2 * 4096 + 2)
    assert(#changed.notes == 1 and changed.notes[1].pitch == 61)

    group.notes = {}
    populate(3)
    group.notes[2].onset = 0
    -- Simulate the host re-sorting after an onset change.
    group.notes[1].setOnset = function(self, value)
        self.onset = value
        table.sort(self.parent.notes, function(a, b) return a.onset < b.onset end)
    end
    local moved = run(edit(1, {onset = 4 * SV.QUARTER}))
    assert(moved.notes[1].noteIndex == 3 and moved.verified and project.undo == 2)

    -- One extra copy of an otherwise expected note must fail the postcondition.
    group.notes[2].onset = 0
    group.notes[1].setPitch = function(self, value)
        self.pitch = value
        self.parent.notes[2].pitch = value
    end
    ok, err = pcall(run, edit(1, {pitch = 61}))
    assert(not ok and err.code == "HOST_POSTCONDITION_FAILED")
    assert(err.details.undoRequired and project.undo == 3)

    group.notes = {}
    populate(2)
    group.notes[2].onset = 0
    local duplicates = run(edit(1, {pitch = 61}), edit(2, {pitch = 61}))
    assert(duplicates.changedCount == 2 and #duplicates.notes == 2 and duplicates.verified)
    assert(duplicates.undoRecordCount == 1 and project.undo == 4)
end

local suite = assert(arg[1])
suites[suite]()
print(suite)
-- The host would otherwise continue into its independent smoke scenarios.
os.exit(0)
