#!/usr/bin/env bash
#
# The command a CI deploy key is forced to run, from its authorized_keys line:
#
#   restrict,command="<checkout>/core/deploy/forced-command.sh dev" ssh-ed25519 ...
#   restrict,command="<checkout>/core/deploy/forced-command.sh production" ssh-ed25519 ...
#
# sshd puts whatever the client asked to run in SSH_ORIGINAL_COMMAND and runs
# this instead, so that variable is the only input a key holder controls. The
# dev key deploys origin/main and accepts nothing. The production key accepts
# one commit SHA, as 40 lowercase hex characters, and hands it to deploy.sh
# --ref, which still refuses a commit not reachable from origin/main; or
# "rollback <SHA>", which runs deploy.sh --rollback and refuses unless the
# commit it last replaced is that SHA, so the key can step back one deploy and
# no further. The value never reaches a shell, so the patterns are the parser.
#
# Exit codes: 1 usage or a refused request; otherwise deploy.sh's own.

set -euo pipefail
export LC_ALL=C

here=$(cd -- "${BASH_SOURCE[0]%/*}" && pwd)
request=${SSH_ORIGINAL_COMMAND-}

refuse() {
	echo "forced-command: $*" >&2
	exit 1
}

case ${1-} in
dev)
	[[ -z $request ]] || refuse "the dev key takes no command; it deploys origin/main. Connect with no command."
	exec "$here/deploy.sh" --yes
	;;
production)
	if [[ $request =~ ^rollback\ ([0-9a-f]{40})$ ]]; then
		exec "$here/deploy.sh" --yes --rollback --expect "${BASH_REMATCH[1]}"
	fi
	[[ $request =~ ^[0-9a-f]{40}$ ]] ||
		refuse "the production key takes one full commit SHA, 40 lowercase hex characters, or 'rollback <SHA>', and nothing else."
	exec "$here/deploy.sh" --yes --ref "$request"
	;;
*)
	refuse "usage: forced-command.sh dev|production, named in authorized_keys"
	;;
esac
