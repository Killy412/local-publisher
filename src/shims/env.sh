# Sourced by every non-interactive bash of a release (through BASH_ENV): puts this directory first
# on PATH so that the deploy scripts' `scp` goes through the progress-reporting wrapper next to it.
_publisher_shims="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
case ":$PATH:" in
  *":$_publisher_shims:"*) ;;
  *) PATH="$_publisher_shims:$PATH"; export PATH ;;
esac
unset _publisher_shims
