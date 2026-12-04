export interface ShellWord {
  text: string;
  dynamic: boolean;
  quoted: boolean;
  start: number;
  end: number;
}

export interface ShellStdin {
  text: string;
  dynamic: boolean;
  start: number;
  end: number;
}

export interface ShellCommand {
  words: ShellWord[];
  inputs: string[];
  stdin: ShellStdin[];
}

export interface ShellScript {
  commands: ShellCommand[];
  nested: string[];
}

type Redirect = "input" | "output" | "herestring" | "heredoc" | "heredoc-tabs";
interface PendingHeredoc { command: ShellCommand; delimiter: string; quoted: boolean; tabs: boolean }

const BREAKS = new Set([";", "&", "|", "(", ")", "\n"]);
const DOUBLE_ESCAPES = new Set(['"', "\\", "$", "`"]);

export function closingParen(source: string, from: number): number {
  let depth = 1;
  for (let i = from; i < source.length; i++) {
    const c = source[i];
    if (c === "\\") i++;
    else if (c === "'") {
      const close = source.indexOf("'", i + 1);
      if (close < 0) return -1;
      i = close;
    } else if (c === '"') {
      i = closingDouble(source, i + 1);
      if (i < 0) return -1;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

function closingDouble(source: string, from: number): number {
  for (let i = from; i < source.length; i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === '"') return i;
  }
  return -1;
}

function closingTick(source: string, from: number): number {
  for (let i = from; i < source.length; i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === "`") return i;
  }
  return -1;
}

export function substitutions(text: string): string[] | null {
  const found: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "$" && text[i + 1] === "(") {
      const close = closingParen(text, i + 2);
      if (close < 0) return null;
      found.push(text.slice(i + 2, close));
      i = close;
    } else if (text[i] === "`") {
      const close = closingTick(text, i + 1);
      if (close < 0) return null;
      found.push(text.slice(i + 1, close));
      i = close;
    }
  }
  return found;
}

export function readShell(source: string): ShellScript | null {
  const commands: ShellCommand[] = [];
  const nested: string[] = [];
  const heredocs: PendingHeredoc[] = [];
  let command: ShellCommand = { words: [], inputs: [], stdin: [] };
  let word: ShellWord | null = null;
  let redirect: { kind: Redirect } | null = null;
  let i = 0;

  const current = (): ShellWord => (word ??= { text: "", dynamic: false, quoted: false, start: i, end: i });

  const endWord = () => {
    if (!word) return;
    const done = word;
    done.end = i;
    word = null;
    const target = redirect;
    redirect = null;
    if (!target) return void command.words.push(done);
    if (target.kind === "input") command.inputs.push(done.text);
    else if (target.kind === "herestring") command.stdin.push({ text: done.text, dynamic: done.dynamic, start: done.start, end: done.end });
    else if (target.kind !== "output") heredocs.push({ command, delimiter: done.text, quoted: done.quoted, tabs: target.kind === "heredoc-tabs" });
  };

  const endCommand = () => {
    endWord();
    redirect = null;
    if (command.words.length || command.stdin.length || command.inputs.length) commands.push(command);
    command = { words: [], inputs: [], stdin: [] };
  };

  const readBodies = (): boolean => {
    for (const heredoc of heredocs.splice(0)) {
      const start = i;
      let end = source.length;
      let next = source.length;
      while (i < source.length) {
        const lineEnd = source.indexOf("\n", i);
        const stop = lineEnd < 0 ? source.length : lineEnd;
        const line = source.slice(i, stop);
        if ((heredoc.tabs ? line.replace(/^\t+/, "") : line) === heredoc.delimiter) {
          end = i;
          next = lineEnd < 0 ? source.length : lineEnd + 1;
          break;
        }
        i = lineEnd < 0 ? source.length : lineEnd + 1;
      }
      const text = source.slice(start, end);
      let dynamic = false;
      if (!heredoc.quoted && /[$`]/.test(text)) {
        const found = substitutions(text);
        if (!found) return false;
        nested.push(...found);
        dynamic = true;
      }
      heredoc.command.stdin.push({ text, dynamic, start, end });
      i = next;
    }
    return true;
  };

  while (i < source.length) {
    const c = source[i]!;
    if (c === "\\") {
      if (source[i + 1] === "\n") {
        i += 2;
        continue;
      }
      const into = current();
      into.text += source[i + 1] ?? "";
      into.quoted = true;
      i += 2;
    } else if (c === "'") {
      const close = source.indexOf("'", i + 1);
      if (close < 0) return null;
      const into = current();
      into.text += source.slice(i + 1, close);
      into.quoted = true;
      i = close + 1;
    } else if (c === '"') {
      const into = current();
      into.quoted = true;
      i++;
      for (;;) {
        if (i >= source.length) return null;
        const d = source[i]!;
        if (d === '"') break;
        if (d === "\\") {
          const next = source[i + 1] ?? "";
          if (next === "\n") i += 2;
          else {
            into.text += DOUBLE_ESCAPES.has(next) ? next : `\\${next}`;
            i += 2;
          }
        } else if (d === "$" && source[i + 1] === "(") {
          const close = closingParen(source, i + 2);
          if (close < 0) return null;
          nested.push(source.slice(i + 2, close));
          into.text += source.slice(i, close + 1);
          into.dynamic = true;
          i = close + 1;
        } else if (d === "`") {
          const close = closingTick(source, i + 1);
          if (close < 0) return null;
          nested.push(source.slice(i + 1, close));
          into.text += source.slice(i, close + 1);
          into.dynamic = true;
          i = close + 1;
        } else {
          if (d === "$") into.dynamic = true;
          into.text += d;
          i++;
        }
      }
      i++;
    } else if (c === "$" && source[i + 1] === "(") {
      const close = closingParen(source, i + 2);
      if (close < 0) return null;
      nested.push(source.slice(i + 2, close));
      const into = current();
      into.text += source.slice(i, close + 1);
      into.dynamic = true;
      i = close + 1;
    } else if (c === "`") {
      const close = closingTick(source, i + 1);
      if (close < 0) return null;
      nested.push(source.slice(i + 1, close));
      const into = current();
      into.text += source.slice(i, close + 1);
      into.dynamic = true;
      i = close + 1;
    } else if (c === "$") {
      const into = current();
      into.text += c;
      into.dynamic = true;
      i++;
    } else if (c === "#" && !word) {
      const lineEnd = source.indexOf("\n", i);
      i = lineEnd < 0 ? source.length : lineEnd;
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
    } else if ((c === "<" || c === ">") && source[i + 1] === "(") {
      const close = closingParen(source, i + 2);
      if (close < 0) return null;
      nested.push(source.slice(i + 2, close));
      const into = current();
      into.text += source.slice(i, close + 1);
      into.dynamic = true;
      i = close + 1;
    } else if (c === "<" || c === ">" || (c === "&" && source[i + 1] === ">")) {
      const fd = word as ShellWord | null;
      if (fd && !fd.quoted && /^\d+$/.test(fd.text)) word = null;
      endWord();
      const operator = /^(?:<<<|<<-|<<|<>|<&|>&|&>>|&>|>>|>\||<|>)/.exec(source.slice(i))![0];
      i += operator.length;
      if (operator.endsWith("&") && /^(?:\d+|-)/.test(source.slice(i))) {
        i += /^(?:\d+|-)/.exec(source.slice(i))![0].length;
        continue;
      }
      redirect = {
        kind: operator === "<<<" ? "herestring" : operator === "<<-" ? "heredoc-tabs" : operator === "<<" ? "heredoc"
          : operator === "<" || operator === "<>" ? "input" : "output",
      };
      while (source[i] === " " || source[i] === "\t") i++;
    } else if (BREAKS.has(c)) {
      endCommand();
      i++;
      if (c === "\n" && heredocs.length && !readBodies()) return null;
    } else {
      current().text += c;
      i++;
    }
  }
  endCommand();
  if (heredocs.length && !readBodies()) return null;
  return { commands, nested };
}
