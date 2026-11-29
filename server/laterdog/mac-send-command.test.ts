import { describe, expect, it } from "vitest";
import { commandSends, commandSendWords } from "./mac-send-command.ts";

const words = (command: string) => {
  const send = commandSends(command);
  return send ? commandSendWords(send, command) : null;
};

describe("a Mac command that sends a message to someone", () => {
  it("is caught for an AppleScript text through Messages, showing who and what", () => {
    expect(words(`osascript -e 'tell application "Messages" to send "d2 test, please ignore" to buddy "+15550104477"'`))
      .toBe("To +15550104477\n\nd2 test, please ignore");
    expect(words(`osascript -e 'tell application "Messages"' -e 'set s to 1st service whose service type = iMessage' -e 'send "hi" to participant "+15550104477" of s' -e 'end tell'`))
      .toBe("To +15550104477\n\nhi");
  });

  it("is caught for a script in JavaScript and for an email through Mail", () => {
    expect(words(`osascript -l JavaScript -e 'const m = Application("Messages"); m.send("hello", {to: m.buddies["sam@example.com"]})'`)).toBe("To sam@example.com\n\nhello");
    expect(words(`osascript <<'EOF'\ntell application "Mail"\nset m to make new outgoing message with properties {subject:"Hi", content:"See you", visible:false}\ntell m to make new to recipient with properties {address:"sam@example.com"}\nsend m\nend tell\nEOF`))
      .toBe("To sam@example.com\n\nSee you");
  });

  it("is caught for mail, sendmail and a shortcut that sends, saying plainly when it can't read who or what", () => {
    expect(words(`echo "body text" | mail -s "Subject" sam@example.com`)).toBe("To sam@example.com\n\nbody text");
    expect(words("sendmail -t < /tmp/msg.eml")).toBe("This sends a message from your Mac with sendmail. later.dog can't read who it goes to or what it says, so it asks first.\n\nsendmail -t < /tmp/msg.eml");
    expect(words(`shortcuts run "Send Message to Mom"`)).toMatch(/^This sends a message from your Mac with the "Send Message to Mom" shortcut\. .* so it asks first\./);
    expect(words(`cd ~ && osascript -e "tell application \\"Messages\\" to send \\"$MSG\\" to buddy \\"$TO\\""`)).toMatch(/^This sends a message from your Mac with Messages\. later\.dog can't read who it goes to or what it says, so it asks first\./);
    expect(words(`sudo /usr/sbin/sendmail sam@example.com < note.txt`)).toMatch(/^This sends a message to sam@example\.com from your Mac with sendmail\. later\.dog can't read what it says/);
  });

  it("lets reading texts and unrelated commands through", () => {
    for (const command of [
      `sqlite3 ~/Library/Messages/chat.db 'select text from message limit 5'`,
      `osascript -e 'tell application "Finder" to get name of every window'`,
      `osascript -e 'tell application "Messages" to get name of every chat'`,
      `osascript -e 'display notification "Build done"'`,
      "grep mail ~/notes.txt",
      "ls ~/Library/Mail",
      "shortcuts list",
      `shortcuts run "Resize Images"`,
      "git log --format=%ae | sort -u",
      "open -a Mail",
      "mail --help",
    ]) expect(commandSends(command), command).toBeNull();
  });
});
