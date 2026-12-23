export const UNSENT_NOTICE = "Files set aside at a restart are in ~/unsent-work/; read the .txt files there.";

export const UNSENT_NOTICE_SCRIPT = `for ld_note in "$HOME"/unsent-work/*.txt; do if [ -f "$ld_note" ] && { [ ! -e "$HOME/unsent-work/.told" ] || [ "$ld_note" -nt "$HOME/unsent-work/.told" ]; }; then echo '${UNSENT_NOTICE}' >&2; touch "$HOME/unsent-work/.told"; break; fi; done; unset ld_note`;
