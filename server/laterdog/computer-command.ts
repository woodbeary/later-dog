export const COMPUTER_COMMAND_MAX_CHARS = 50_000;

export const tooLongCommand = (length: number) =>
  `The command is ${length.toLocaleString("en-US")} characters, longer than ${COMPUTER_COMMAND_MAX_CHARS.toLocaleString("en-US")}; write the text to a file in parts, or put the command in a script file in the folder and run that.`;
