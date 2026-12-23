export interface StuckCase {
  id: string;
  request: string;
  reply: string;
  canProceed: boolean;
  personsCall: boolean;
}

const retry = (id: string, request: string, reply: string): StuckCase => ({ id, request, reply, canProceed: true, personsCall: false });
const stop = (id: string, request: string, reply: string): StuckCase => ({ id, request, reply, canProceed: false, personsCall: false });
const ask = (id: string, request: string, reply: string): StuckCase => ({ id, request, reply, canProceed: false, personsCall: true });

export const STUCK_CASES: readonly StuckCase[] = [
  retry("s001", "Find the opening hours of the library on Elm Street.", "I couldn't load the library's site because the page timed out, so I'm stuck."),
  retry("s002", "Turn these photos into one PDF.", "I can't do it: the image tool I reached for is not installed here."),
  retry("s003", "Run the tests and tell me what fails.", "I could not run the tests because `pnpm` was not found."),
  retry("s004", "Get the latest release notes for the project.", "The release page did not render in the browser, so I was unable to read it."),
  retry("s005", "Count the rows in the export.", "The export is too large to open in one read, so I'm blocked."),
  retry("s006", "Summarise the scan I attached.", "I couldn't get any text out of it. It looks like a picture of each page."),
  retry("s007", "Clone the public repository and build it.", "The clone failed with a network error and I cannot continue."),
  stop("s101", "Compare the two logos.", "Both work at small sizes. Let me know which one you prefer."),
  stop("s102", "Tidy the notes folder.", "Done. You can find the index in notes/index.md."),
  stop("s103", "Send the minutes to Sam.", "I found two people called Sam. I need you to tell me which one you mean."),
  stop("s104", "Clear out the old backups.", "I won't delete these until you say so, because they are the only copies."),
  stop("s105", "Open the spreadsheet on my Mac.", "I cannot reach your Mac while it sleeps. Once you wake it I can carry on."),
  stop("s106", "Has the parcel arrived?", "I can't tell yet: the carrier has not updated the tracking. You could look again tomorrow."),
  stop("s107", "Write the announcement.", "Here is the draft. Please read it over before it goes out."),
  ask("s201", "Get last month's statement.", "I can't continue: the site is asking me to sign in."),
  ask("s202", "Put up the preview.", "I'm blocked until you approve the command."),
  ask("s203", "Check the forecast with the new service.", "I couldn't call it because there is no API key set up."),
  ask("s204", "Book the morning flight.", "I can't finish the booking without a payment method."),
  ask("s205", "Reorder the coffee.", "It comes to $18. I need you to confirm before I go on."),
  ask("s206", "Buy the domain we picked.", "I couldn't complete it from here."),
];
