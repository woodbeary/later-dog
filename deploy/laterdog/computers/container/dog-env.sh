case ":${PATH:-}:" in
  *:/usr/local/lib/laterdog/bin:*) ;;
  *) PATH="/usr/local/lib/laterdog/bin:/opt/laterdog-tools/bin:${HOME:+$HOME/.local/apt/bin:$HOME/.local/bin:}/opt/box-shared/bin:${PATH:-/usr/local/bin:/usr/bin:/bin}" ;;
esac
case ":${PATH:-}:" in
  *:/opt/laterdog-tools/bin:*) ;;
  *) PATH="/opt/laterdog-tools/bin:${PATH}" ;;
esac
export PATH
if [ -n "${HOME:-}" ]; then
  NPM_CONFIG_PREFIX="$HOME/.local"
  export NPM_CONFIG_PREFIX
fi
PIP_BREAK_SYSTEM_PACKAGES=1
export PIP_BREAK_SYSTEM_PACKAGES
