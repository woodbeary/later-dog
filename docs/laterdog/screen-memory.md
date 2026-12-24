# Screen memory on this Mac

An optional memory of the text that was in your front window, so a dog on your Mac can find something
you just looked at. It is off until you turn it on.

**Real capture on a Mac has not been tried yet.** The automated tests use a fake reader, so treat the
checklist at the end as the first real test.

## Turning it on

The feature is behind a switch. Without `"features": { "screenMemory": true }` in later.dog's
`config.json` there is no menu, nothing is read and dogs get no search tool. Set it, then restart
later.dog. Taking it out stops reading within one round, and leaves only **Clear History** if there is
history.

1. Choose **later.dog → Screen Memory → Turn On…** in the menu bar.
2. If macOS has not allowed later.dog under Accessibility, choose **Ask macOS**, allow it, then choose
   **Turn On…** again. Nothing else in this feature asks for a permission.
3. Read what it says and confirm.
4. Bring an app to the front, click the **Memory** icon in the menu bar and choose **Allow** for that app.
   Nothing is remembered until you do.

When you turn it on again after turning it off, the apps you allowed before are still allowed. The
confirmation names them, and says that any history you did not clear can be searched again.

## Controls

The **Memory** icon shows while screen memory is on. From it you can pause and resume, allow or remove
the app in front, remove any allowed app together with its history, clear the whole history, or turn the
feature off. Pause, clear and off take effect at once. Turning it off keeps the history until you choose
**Clear History**, and dogs cannot search it while it is off.

Reading also stops while the screen is locked or the Mac is asleep. If reading fails, the menu says
**Reading failed, nothing is being remembered** and the icon reads **Memory not reading**.

## What is kept and what is left out

About every 15 seconds the text of the front window is read through macOS accessibility, if that app is
on your list. No pictures are taken and nothing is clicked or typed. The text can include parts of the
window that are scrolled out of view. A long field gives what is in view where the app says what that is,
and otherwise a piece of it.

Left out, even if listed:

- password managers, finance and banking apps, and later.dog itself;
- private browser windows, and browsers whose menus are not in English, because private windows are
  recognised by the words on them;
- web browsers whose private windows cannot be recognised. The Memory icon says so when one is in front;
- password and other secure fields, and fields labelled as passwords, codes or card numbers, with
  everything inside them;
- windows whose title mentions a password or a bank, or names a password manager or one of a list of
  money services;
- browser pages whose address names a bank, a password manager or one of those services, and pages that
  belong to a browser extension;
- a window whose title changes while it is being read, that time.

Banking and money websites are only recognised by those names. A bank whose page title and address name
neither the word bank nor a listed service is remembered like any other page.

These rules work from names, labels and titles. They do not find a secret typed into ordinary text.

The text stays in `screen-memory/memory.db` in later.dog's own folder under
`~/Library/Application Support/`, readable only by your account. The same text is stored once, and the
oldest entries go when there are more than 2,000 or they pass 6 MB. It is left out of workspace backups
and of a move to My Cloud.

## What dogs can do with it

A dog whose engine runs on this Mac gets one read-only tool, `search_screen_memory`. That includes a
dog that does other work on a cloud computer, which can take what it finds there. A dog whose engine runs
on a cloud computer, a dog in My Cloud and a dog with its own list of MCP servers do not get it.

The dog can use it in any of its turns, including one started by someone else's message, a webhook or a
routine. Your approval settings apply to its use as to any other tool.

**What a search finds leaves the Mac.** The matching text goes to that dog's AI model as part of its
request and stays in that conversation, which goes wherever your conversations go, backups and moves
included. Clearing the history does not remove it from conversations.

## Trying it on a Mac

- Allow a text editor, type a sentence in it, wait half a minute, then ask a dog to search for it.
- Do the same in an app you did not allow. The dog should find nothing.
- Allow a browser. Open a private window with a made-up sentence in it. The dog should find nothing.
- Type a made-up password into a password field in an allowed app. The dog should find nothing.
- Pause, type something new, resume, and check that the paused sentence is missing.
- Check that the **Memory** icon never reads **Memory not reading**.
- Try the apps you care about. Some apps built on web technology may give little or no text, and which
  ones do has not been checked.
- Clear the history and search again.
