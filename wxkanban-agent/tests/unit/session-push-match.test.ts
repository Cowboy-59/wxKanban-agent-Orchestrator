import { beforeAll, describe, expect, it } from "vitest";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

// [SCOPE 165 / T022] BEGIN — reading a command line for git push (FR-010, DQ-22)
// [SCOPE 165 / T029] MODIFIED-BY — reader fails closed (DQ-33): rows M1–M11, S2–S4, F1, N1, N2, timing
// [SCOPE 165 / T034] MODIFIED-BY — DQ-37 rows
// [SCOPE 165 / T036] MODIFIED-BY — DQ-41: an alias lookup that throws
const REMOTE = resolve(__dirname, "..", "..", "..", "_wxAI", "remote");
type Verdict = "push" | "unclear" | null;
type Match = (command: string, opts?: { ps?: boolean; resolveAlias?: (name: string) => string | null; budgetMs?: number }) => Verdict;
let pushVerdict: Match;
beforeAll(async () => {
  pushVerdict = ((await import(pathToFileURL(join(REMOTE, "session-push-match.mjs")).href)) as { pushVerdict: Match }).pushVerdict;
});

const aliases: Record<string, string> = { p: 'push', pf: 'push --force', lg: 'log --oneline', sh: '!git push origin HEAD', co: 'checkout', loop: 'loop', gui: 'push', citool: 'push' };
const resolveAlias = (n: string): string | null => aliases[n] ?? null;
const cases: Array<[string, Verdict]> = [
  // certain pushes
  ['git push', 'push'],
  ['git push origin main', 'push'],
  ['git push --tags', 'push'],
  ['git add -A && git commit -m wip && git push', 'push'],
  ['git status; git push origin HEAD', 'push'],
  ['cd wxkanban-agent && git push -u origin feature', 'push'],
  ['git -C . push', 'push'],
  ['GIT_TRACE=1 git push', 'push'],
  ['/usr/bin/git   push origin main', 'push'],
  ['git -c user.name="a;b" push', 'push'],
  ['git -C "/tmp/a&b" push', 'push'],
  ['git -C /tmp/a\\;b push', 'push'],
  ["git -c core.editor='x | y' push origin", 'push'],
  ['git --git-dir=.git --work-tree=. push', 'push'],
  ['git --no-pager push', 'push'],
  ['git pu""sh', 'push'],
  ["git 'push'", 'push'],
  ['git p\\ush', 'push'],
  ['git \\\n  push origin main', 'push'],
  ['GIT push', 'push'],
  ['git.exe push', 'push'],
  ['"C:\\Program Files\\Git\\cmd\\git.exe" push', 'push'],
  ['sudo git push', 'push'],
  ['env FOO=1 git push', 'push'],
  ['timeout 30 git push', 'push'],
  ['xargs git push < remotes', 'push'],
  ['find . -maxdepth 0 -exec git push \\;', 'push'],
  ['bash -c "git push"', 'push'],
  ["bash -lc 'cd x && git push origin main'", 'push'],
  ['sh -c "git status; git push"', 'push'],
  ['eval "git push"', 'push'],
  ['eval git push', 'push'],
  ['echo "git push" | bash', 'push'],
  ['bash <<< "git push"', 'push'],
  ["bash <<'EOF'\ngit push\nEOF", 'push'],
  ["cat > /tmp/x <<'EOF'\ndon't worry\nEOF\ngit push", 'push'],
  ['echo $(git push)', 'push'],
  ['echo "$(git push 2>&1)"', 'push'],
  ['echo `git push`', 'push'],
  ['(git push)', 'push'],
  ['{ git push; }', 'push'],
  ['if true; then git push; fi', 'push'],
  ['git send-pack origin main', 'push'],
  ['git subtree push --prefix=a origin b', 'push'],
  ['git lfs push origin main', 'push'],
  ['git p', 'push'],
  ['git pf origin', 'push'],
  ['git sh', 'push'],
  ['alias gp="git push"; gp', 'push'],
  ['alias g=git; g push', 'push'],
  ['git submodule foreach "git push"', 'push'],
  ['f() { git push; }; f', 'push'],
  ['git commit -m x\ngit push', 'push'],
  ['git status # note\ngit push', 'push'],
  ['git push 2>&1 | tail -5', 'push'],
  ['git push&', 'push'],
  ['git commit -m "$(cat <<\'EOF\'\ndon\'t worry\nEOF\n)" && git push', 'push'],
  ['git commit -m "$(cat <<EOF\nit\'s (done\nEOF\n)"; git push origin main', 'push'],
  ['echo "$(echo `git push`)"', 'push'],
  ['x=$( (git push) )', 'push'],
  ['case "$x" in a) git push;; esac', 'push'],
  ['diff <(git push) /dev/null', 'push'],
  ['git rebase -x "git push" main', 'push'],
  // cannot tell: refused as unclear
  ['g=git; $g push', 'unclear'],
  ['"$GIT" push origin', 'unclear'],
  ['$(which git) push', 'unclear'],
  ['git $cmd origin main', 'unclear'],
  ['git "$@"', 'unclear'],
  ['f() { git "$@"; }; f push', 'unclear'],
  ['git -c alias.x=push x', 'unclear'],
  ['git -C $x', 'unclear'],
  ['/usr/bin/gi? push', 'unclear'],
  ['git pu{sh,ll}', 'unclear'],
  ["git $'pu\\x73h'", 'unclear'],
  ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.z GIT_CONFIG_VALUE_0=push git z', 'unclear'],
  ['git loop', 'unclear'],
  // not a push
  ['git commit -m "no push here"', null],
  ['git commit -m "explain why git push is refused"', null],
  ['git diff _wxAI/remote/session-push-guard.mjs', null],
  ['git log --oneline -5', null],
  ['git status', null],
  ['git lg', null],
  ['git co main', null],
  ['git -C "$dir" status', null],
  ['git --git-dir="$d/.git" log', null],
  ['git diff $(git merge-base HEAD main)', null],
  ['git stash push -m wip', null],
  ['git add push.txt', null],
  ['git checkout -b push', null],
  ['grep -rn "git push" docs', null],
  ['echo "run git push later"', null],
  ['npm run push', null],
  ['ls push', null],
  ["cat > notes.md <<'EOF'\nthen run git push origin main\nEOF", null],
  ['node -e "console.log(1)"', null],
  ['git commit -m "$(cat <<\'EOF\'\nfix: the push guard\nEOF\n)"', null],
  ['git config --get alias.p', null],
  ['git remote -v', null],
  ['git fetch origin && git rebase origin/main', null],
  ['git commit -m "$(cat <<\'EOF\'\ndon\'t push yet\nEOF\n)"', null],
  ['echo $((1+2)) && git status', null],
  ['case "$x" in a) git status;; esac', null],
  ['', null],
  // DQ-33 (T029). M1: a command word built at run time
  ['x="git push"; $x', 'unclear'],
  ['g=git p=push; $g $p', 'unclear'],
  ['g=git; p=push; "$g" "$p"', 'unclear'],
  ['{git,push}', 'unclear'],
  ['IFS=,; x=git,push; $x', 'unclear'],
  ['$(echo git) $(echo push)', 'unclear'],
  ["$(printf 'gi%s pu%s' t sh)", 'unclear'],
  ["$'git' $'push' origin main", 'unclear'],
  ['{git,} {push,} origin main', 'unclear'],
  ['printf -v c "git push"; $c', 'unclear'],
  ['read -r a b <<< "git push"; $a $b', 'unclear'],
  ['"$HOME/bin/tool" x', null],
  ['"$EDITOR" file', 'unclear'],
  // M2: text handed to a runner is read only when it is written out
  ['x="git push"; eval "$x"', 'unclear'],
  ['x="git push"; bash -c "$x"', 'unclear'],
  [`eval "$(echo 'git push')"`, 'unclear'],
  [". <(echo 'git push')", 'push'],
  ['echo Z2l0IHB1c2gK | base64 -d | sh', 'unclear'],
  ["printf 'gi%s push' t | sh", 'push'],
  ["echo -e 'gi\\x74 push' | bash", 'unclear'],
  ['echo push | xargs git', 'unclear'],
  ['echo push | xargs -I{} git {}', 'unclear'],
  ["env -S 'git push'", 'push'],
  ['trap "git push" EXIT', 'push'],
  ["trap 'git push' EXIT; true", 'push'],
  ['script -qc "git push" /dev/null', 'push'],
  ['sh <<< "$CMD"', 'unclear'],
  ["eval bash <<'EOF'\ngit push\nEOF", 'push'],
  ["{ sh; } <<< 'git push'", 'push'],
  ["sh /dev/stdin <<< 'git push'", 'push'],
  ["exec 3<<<'git push'; bash <&3", 'unclear'],
  ["echo 'git push' | xargs -0 sh -c", 'unclear'],
  ['echo git push | xargs env', 'unclear'],
  ["echo 'git push' > r.sh; sh ./r.sh", 'unclear'],
  ['echo hello | sh', null],
  ['ls *.ts | xargs git add', null],
  // M3: a redirection between git and its subcommand
  ['git 2>/dev/null push', 'push'],
  ['git >/dev/null push', 'push'],
  ['git </dev/null push', 'push'],
  ['git 2>&1 push', 'push'],
  ['git &>/dev/null push', 'push'],
  ['git >&2 push', 'push'],
  ['git 3<&0 push', 'push'],
  ['git <<<x push', 'push'],
  // M4: \' inside $'…'
  ["echo $'\\'' ; git push #'", 'push'],
  ["x=$'\\''; git push # '", 'push'],
  ["echo $'don\\'t' && git push origin main", 'push'],
  // M5: a case pattern's ) inside a quoted $( )
  ['echo "$(case a in a) git push;; esac)"', 'push'],
  ['v="$(case "$1" in a) echo x;; esac)"; git push', 'push'],
  // M6: here-document tags after quote removal; arithmetic << is not a here-document; never closed
  ['cat <<E"O"F\nhi\nEOF\ngit push', 'push'],
  ["cat <<'EO'F\nhi\nEOF\ngit push", 'push'],
  ['cat <<E\\OF\nhi\nEOF\ngit push', 'push'],
  ['(( x = 1<<2 ))\ngit push', 'push'],
  ['echo $((1<<2))\ngit push', 'push'],
  ["cat <<'EOF'\nnever closed", 'unclear'],
  ['cat <<EOF', 'unclear'],
  ["echo 'unterminated", 'unclear'],
  // M7: substitutions in an unquoted-tag here-document body
  ['cat <<EOF\n$(git push)\nEOF', 'push'],
  ['cat <<EOF\n`git push`\nEOF', 'push'],
  ['cat > /dev/null <<EOF\n${x:-$(git push)}\nEOF', 'push'],
  ["cat <<'EOF'\n$(git push)\nEOF", null],
  // M8: git's push programs by name
  ['git-push origin main', 'push'],
  ['git-send-pack x', 'push'],
  ['/usr/lib/git-core/git-push origin main', 'push'],
  ['git http-push url ref', 'push'],
  ['git-http-push url ref', 'push'],
  ['"$(git --exec-path)"/git-push origin', 'push'],
  // M10 / F2: an alias set on the line or config moved: a subcommand that is not git's own is unclear
  ['git config alias.x push && git x', 'unclear'],
  ['git config --local alias.zz3 "push origin"; git zz3', 'unclear'],
  ['HOME=/tmp/h git x', 'unclear'],
  ['XDG_CONFIG_HOME=/tmp/xdg git x', 'unclear'],
  ['git -c include.path=../cfg x', 'unclear'],
  ['git config alias.x push && git status', null],
  // S2: names that are not git builtins can be alias-shadowed
  ['git gui', 'push'],
  ['git citool', 'push'],
  // S3: text git is told to run
  ["git -c core.editor='git push #' commit", 'push'],
  ["git -c sequence.editor='git push #' rebase -i HEAD", 'push'],
  ["git -c core.pager='!git push #' log", 'push'],
  ["git -c diff.external='git push #' diff", 'push'],
  ["git -c core.sshCommand='git push #' fetch", 'push'],
  ["git -c credential.helper='!git push #' fetch", 'push'],
  ['GIT_EDITOR="git push #" git commit --allow-empty', 'push'],
  ['GIT_SEQUENCE_EDITOR="git push #" git rebase -i HEAD', 'push'],
  ['GIT_PAGER="git push #" git log', 'push'],
  ['GIT_SSH_COMMAND="git push #" git fetch', 'push'],
  ['EDITOR="git push #" git commit', 'push'],
  ['VISUAL="git push #" git commit', 'push'],
  ['GIT_EDITOR="$E" git commit', 'unclear'],
  ["git difftool -x 'git push' HEAD", 'push'],
  // S4: shell aliases expanded one level only
  ["alias a=b; alias b='git push'; a", 'unclear'],
  ['alias a="git "; alias b=push; a b', 'unclear'],
  // F1: a mention is not run: only the arguments of the command that runs text are read
  ['git add . && git commit -m "explain git push rules"', null],
  ['rg -n "git push" .', null],
  ['source venv/activate; echo "git push"', null],
  ['find . -name "*.md" | xargs grep -l "git push"', null],
  ['bash scripts/run.sh && git commit -m "git push later"', null],
  ['echo "git push" > notes.md; . ./venv/bin/activate', null],
  ['watch -n1 "git status"', null],
  // N1: lfs and subtree push only when push is their own subcommand
  ['git lfs track "$p"', null],
  ['git subtree split -P "$dir"', null],
  ['git lfs "$x"', 'unclear'],
  // N2: echo and printf words are a mention unless piped to a shell
  ['echo git push', null],
  ["printf 'git push\\n'", null],
  ['echo git push | sh', 'push'],
  ['git -C $dir status', null],
  // DQ-37 (T034): where the reader cannot follow the shell, it refuses by tripwire
  // FN-1: bash splits words on space, tab and newline only; any other blank outside quotes is unclear
  ['git push\r', 'unclear'],
  ['git status\r', 'unclear'],
  ['echo a\u00a0b; git status', 'unclear'],
  ['x=\u2003; git status', 'unclear'],
  ['printf "a\\tb"', null],
  // FN-2: an unquoted here-document body joins backslash-newline before the closing tag is sought
  ['bash <<E\ngit pu\\\nsh\nE', 'push'],
  ['bash <<E\nE\\\n\ngit push\nE', 'push'],
  ['cat <<E\nhello \\\nworld\nE', null],
  // FN-3: a here-document tag with $, a backquote or a parenthesis
  ['bash <<$x\ngit push\n$x', 'push'],
  ['cat <<$(x)\nhello\n$(x)', 'unclear'],
  ['cat <<`x`\nhello\n`x`', 'unclear'],
  ['cat <<EOF\nhi\nEOF', null],
  // FN-4: a shell fed text, xargs or parallel behind a wrapper the reader does not know
  ["chrt -o 0 bash <<< 'git push'", 'push'],
  ["echo 'git push' | taskset 1 sh", 'push'],
  ['echo push | ionice -c3 xargs git', 'unclear'],
  ['taskset 1 bash < "$f"', 'unclear'],
  ['echo "$c" | taskset 1 bash -s', 'unclear'],
  ["chrt -o 0 bash <<< 'ls'", null],
  ['taskset -c 0 npm test', null],
  ['grep bash notes.txt', null],
  ['which bash', null],
  // FN-5: a shell inside a process substitution or under coproc; exec into a process substitution
  ["echo 'git push' > >(bash)", 'unclear'],
  ['echo push > >(xargs git)', 'unclear'],
  ['exec > >(bash)', 'unclear'],
  ['coproc bash', 'unclear'],
  ['diff <(sort a) <(sort b)', null],
  ['coproc cat', null],
  // FN-6, FN-12: startup files, prompt and trace text, the git proxy, and the expanding @ operators
  ['BASH_ENV=be.sh bash -c true', 'unclear'],
  ['ENV=$f sh -i', 'unclear'],
  ["PS4='$(git push)' bash -xc true", 'push'],
  ["export PS4='`git push`'; set -x; :", 'push'],
  ["PROMPT_COMMAND='git push' bash -i", 'push'],
  ["GIT_PROXY_COMMAND='git push' git fetch git://example.com/r", 'push'],
  ["x='$(git push)'; echo ${x@P}", 'unclear'],
  ['echo ${x@E}', 'unclear'],
  ['BASH_ENV=/dev/null bash -c true', null],
  ["PS4='+ ' bash -xc true", null],
  ['echo ${x@Q}', null],
  // FN-7: a subscript substitution on a line with an arithmetic context is read as a command line
  ["x='a[$(git push)]'; echo $((x))", 'push'],
  ["test -v 'a[`git push`]'", 'push'],
  ["x='a[$(ls)]'; echo $((x))", 'unclear'],
  ["x='a[1]'; echo $((x))", null],
  // DQ-39 drops the arithmetic-line condition: this echo was null under DQ-37, it is read now
  ["echo 'a[$(git push)]'", 'push'],
  // FN-8: hash -p
  ['hash -p /usr/bin/git x; x push', 'unclear'],
  ['hash -r', null],
  // FN-9: env short flags written together
  ["env -vS 'git push'", 'push'],
  ["env -i -S 'git push'", 'push'],
  ['env -i FOO=1 npm test', null],
  // FN-10: a git subcommand that is not git's own and near push, send-pack or http-push (help.autocorrect)
  ['git pusj origin main', 'unclear'],
  ['git send-p origin', 'unclear'],
  ['git pull', null],
  ['git stash push -m wip', null],
  // TV-2: text another program runs, and a dynamic word before push
  ["git -c protocol.ext.allow=always fetch 'ext::sh -c git% push'", 'unclear'],
  [`node -e "require('child_process').execSync('git push')"`, 'unclear'],
  ['strace "$x" push', 'unclear'],
  ['node -e "console.log(1)"', null],
  ['strace -f git status', null],
  // DQ-39 (T034): five more tripwires
  // VD-1: a variable the shell runs or reads commands from, set by a word or a name reference
  ["printf -v PS4 '%s' '$(git push)'; set -x; :", 'unclear'],
  ["printf -v PS4 '$(git push)'; set -x; :", 'unclear'],
  ["read -r PS4 <<< '$(git push)'; set -x; :", 'unclear'],
  ["IFS= read -r PS4 <<< '$(git push)'; set -x; :", 'unclear'],
  ["mapfile -t PS4 <<< '$(git push)'; set -x; :", 'unclear'],
  ["declare -n r=PS4; r='$(git push)'; set -x; :", 'unclear'],
  ["typeset -n r=PS4; r='$(git push)'; set -x; :", 'unclear'],
  ["f() { local -n r=$1; r='$(git push)'; }; f PS4; set -x; :", 'unclear'],
  ["read -r 'PS4' <<< '$(git push)'; set -x; :", 'unclear'],
  ['printf -v BASH_ENV %s x.sh; bash -c :', 'unclear'],
  ['echo hello', null],
  ['echo "$PS1"', null],
  ['echo ${PS4}', null],
  ["printf -v out '%s' x", null],
  ['echo hi # read PS4', null],
  // VD-2: a substitution inside square brackets, on any line
  ["x=abc; v='a[$(git push)]'; echo ${x:v}", 'push'],
  ["v='a[$(git push)]'; arr=([v]=1)", 'push'],
  ["x=abc; v='a[$(git push)]'; echo ${x:0:v}", 'push'],
  ["v='a[$(git push)]'; arr[v]=1", 'push'],
  ["v='a[$(git push)]'; arr+=([v]=1)", 'push'],
  ["arr['a[$(git push)]']=1", 'push'],
  ["x=abc; echo ${x:'a[$(git push)]'}", 'push'],
  ["echo $[ 'a[$(git push)]' ]", 'push'],
  ["echo $['$(git push)']", 'push'],
  ["v='a[$(ls)]'; arr[v]=1", 'unclear'],
  ["grep -n 'a[$(git push)]' f.txt; x=abc; v='a[$(git push)]'; echo ${x:v}", 'push'],
  ["env awk '{ n[$(NF)]++ }' f.txt", 'unclear'],
  ["awk '{ n[$(NF)]++ } END { print length(n) }' f.txt", null],
  ["sed -n 's/a[$(x)]/y/p' f.txt", null],
  ["rg 'a[$(x)]' src", null],
  ['arr[i]=1', null],
  ['echo ${x:1:2}', null],
  ['echo $[1+2]', null],
  // VD-3: BASH_CMDS and BASH_ALIASES bind a name to a program
  ['BASH_CMDS[ls]=/usr/bin/git; ls push', 'unclear'],
  ['BASH_CMDS[gp]=/tmp/bin/git-push; gp', 'unclear'],
  ['BASH_CMDS+=([ls]=/tmp/bin/git-push); ls', 'unclear'],
  ['declare -A BASH_CMDS; BASH_CMDS[ls]=/tmp/bin/git-push; ls', 'unclear'],
  ["shopt -s expand_aliases; BASH_ALIASES[gp]='git push'\ngp", 'unclear'],
  ['echo hi # BASH_CMDS[ls]=/usr/bin/git', null],
  // VD-4: abbreviations of env --split-string
  ["env --split='git push'", 'push'],
  ["env --s='git push'", 'push'],
  ["env --sp='git push'", 'push'],
  ["env --split-s='git push'", 'push'],
  ["env --split-st 'git push'", 'push'],
  ["env --split-string='ls -l'", null],
  ['env --version', null],
  ['env --s', null],
  // VD-5: script with no -c runs a shell on its input
  ["echo 'git push' | script -q /dev/null", 'push'],
  ["echo 'git push' | script -q", 'push'],
  ["echo 'git push' | script /dev/null", 'push'],
  ["echo 'git push' | script -qf /dev/null", 'push'],
  ["echo 'git push' | taskset 1 script -q", 'push'],
  ['echo "$c" | script -q /dev/null', 'unclear'],
  ['script --help', null],
  ['script -V', null],
  ["echo 'git push' | script --help", null],
  ["echo 'git push' | script -V", null],
  ["echo 'ls' | script -q /dev/null", null],
];
const psCases: Array<[string, Verdict]> = [
  ['git push origin main', 'push'],
  ['& git push', 'push'],
  ['& "C:\\Program Files\\Git\\cmd\\git.exe" push', 'push'],
  ['C:\\Git\\cmd\\git.exe push', 'push'],
  ['git status; git push', 'push'],
  ['Invoke-Expression "git push"', 'push'],
  ['cmd /c "git push"', 'push'],
  ['git pu`sh', 'push'],
  ["Start-Process git -ArgumentList 'push','origin'", 'push'],
  ['& $git push', 'unclear'],
  ['git commit -m "no push here"', null],
  ['git status', null],
  // M11 (DQ-33): PowerShell spellings that push are never null
  ["git ('push')", 'unclear'],
  ["git @('push')", 'unclear'],
  ["$a = 'push'; git @a", 'unclear'],
  ["& ('git') push", 'unclear'],
  ["iex ('git' + ' push')", 'unclear'],
  ['Start-Process git "push origin"', 'push'],
  ['pwsh -EncodedCommand ZwBpAHQAIABwAHUAcwBoAA==', 'unclear'],
  ['powershell -enc ZwBpAHQAIABwAHUAcwBoAA==', 'unclear'],
  ["'git push' | iex", 'push'],
  ["git $('push')", 'unclear'],
  ['git ${env:P}', 'unclear'],
  ["[scriptblock]::Create('git push').Invoke()", 'unclear'],
  ["$g = 'git'; & $g", 'unclear'],
  // ...and everyday PowerShell stays null
  ['Get-ChildItem', null],
  ['npm test', null],
  ["Write-Host 'git push'", null],
  ['Get-Content log.txt | Select-String push', null],
  ['git log --oneline -5', null],
  ['Set-Location $env:USERPROFILE; git status', null],
  ['git commit -m "it`"s done"', null],
  ['$x', null],
];

describe("FR-010, DQ-22 reading a command line for a git push", () => {
  it.each(cases)("a shell command line: %j is %j", (command, want) => {
    expect(pushVerdict(command, { resolveAlias })).toBe(want);
  });

  it.each(psCases)("a PowerShell command line: %j is %j", (command, want) => {
    expect(pushVerdict(command, { ps: true, resolveAlias })).toBe(want);
  });

  it("the table is whole: every verdict is exercised for both shells", () => {
    expect(cases.length + psCases.length).toBeGreaterThanOrEqual(240);
    for (const set of [cases, psCases]) expect(new Set(set.map(([, want]) => want))).toEqual(new Set<Verdict>(["push", "unclear", null]));
  });

  it("never throws and never hangs on text that is not a whole command", () => {
    for (const command of ["", " ", "$(", "`", "((", "echo \"open", "git push \"open", "a | | b", "<<EOF", "git -C", "x".repeat(200_000), "$(".repeat(2_000)]) {
      expect(() => pushVerdict(command, { resolveAlias }), command.slice(0, 20)).not.toThrow();
      expect(() => pushVerdict(command, { ps: true, resolveAlias }), command.slice(0, 20)).not.toThrow();
    }
    expect(pushVerdict("git push \"open", { resolveAlias })).toBe("push");
    // Nested deeper than the reader's own stack: refused as unclear, never passed as safe.
    expect(pushVerdict(`${"$(".repeat(50_000)}git push`, { resolveAlias })).not.toBeNull();
    expect(pushVerdict(`${"$(".repeat(50_000)}git push`, { ps: true, resolveAlias })).not.toBeNull();
  });

  it("an alias that names itself, or a chain of aliases, ends: followed to a push or not at all", () => {
    const chain: Record<string, string> = { a: "b", b: "c", c: "push", self: "self", ping: "pong", pong: "ping" };
    const look = (n: string): string | null => chain[n] ?? null;
    expect(pushVerdict("git a", { resolveAlias: look })).toBe("push");
    expect(pushVerdict("git self", { resolveAlias: look })).not.toBe("push");
    expect(pushVerdict("git ping", { resolveAlias: look })).not.toBe("push");
  });

  it("DQ-41: an alias lookup that throws is unclear for a subcommand that is not git's own; git's own never ask", () => {
    let asked = 0;
    const broken = (): string | null => {
      asked++;
      throw new Error("the git aliases could not be read");
    };
    expect(pushVerdict("git zz origin main", { resolveAlias: broken })).toBe("unclear");
    expect(pushVerdict("git status && git zz", { resolveAlias: broken })).toBe("unclear");
    expect(pushVerdict("echo hi; git lg -3", { resolveAlias: broken })).toBe("unclear");
    expect(asked).toBeGreaterThan(0);
    asked = 0;
    expect(pushVerdict("git status", { resolveAlias: broken })).toBeNull();
    expect(pushVerdict("git commit -m wip && git log --oneline -5", { resolveAlias: broken })).toBeNull();
    expect(pushVerdict("npm test", { resolveAlias: broken })).toBeNull();
    expect(asked).toBe(0);
    // a certain push stays a push, not an unclear answer
    expect(pushVerdict("git zz; git push", { resolveAlias: broken })).toBe("push");
    // a lookup that answers "no such alias" is still not a push (the rule is for a failed read only)
    expect(pushVerdict("git zz origin main", { resolveAlias: () => null })).toBeNull();
  });

  it("M9: hostile input near the 200,000-char cap answers in under 2 s; a realistic 133 KB here-document write is null and fast", () => {
    const timed = (command: string, opts: { ps?: boolean; resolveAlias?: (name: string) => string | null } = {}): { v: Verdict; ms: number } => {
      const t = Date.now();
      const v = pushVerdict(command, opts);
      return { v, ms: Date.now() - t };
    };
    let lookups = 0;
    const counting = (): string | null => {
      lookups++;
      return null;
    };
    const hostile = [
      `git ${'-"$x" '.repeat(33_000)}; git push`,
      `git ${'-x/git '.repeat(28_000)}; git push`,
      `${Array.from({ length: 8_000 }, (_, i) => `git z${i}`).join(";")};git push`,
    ];
    for (const command of hostile) {
      expect(command.length).toBeLessThanOrEqual(200_000);
      const r = timed(command, { resolveAlias: counting });
      expect(r.ms, command.slice(0, 30)).toBeLessThan(2_000);
      expect(r.v, command.slice(0, 30)).not.toBeNull();
    }
    expect(lookups).toBeLessThanOrEqual(16 * hostile.length);
    // many git words, each with many options: still linear, and no push in it
    const chain = timed(`${"git -c a=b ".repeat(16_000)}status`, { resolveAlias });
    expect(chain.ms).toBeLessThan(2_000);
    // DQ-42: no push in it, but the later git words are not the line's first command and their
    // subcommand ("git") is not built in: unclear, not null
    expect(chain.v).toBe("unclear");
    // over the cap: unclear, not parsed
    expect(pushVerdict(`git status ${"x".repeat(200_001)}`)).toBe("unclear");
    // a budget that has run out: unclear, never null
    expect(pushVerdict(`${"git status; ".repeat(15_000)}`, { budgetMs: 0 })).toBe("unclear");
    const body = Array.from({ length: 3_000 }, (_, i) => `const v${i} = "$x" + \`git ${i}\`; // -a -b -c`).join("\n");
    const write = `cat > f.ts <<'EOF'\n${body}\nEOF`;
    expect(write.length).toBeGreaterThan(130_000);
    const r = timed(write, { resolveAlias });
    expect(r.v).toBeNull();
    expect(r.ms).toBeLessThan(500);
    expect(pushVerdict(`${write}\ngit push`, { resolveAlias })).toBe("push");
  });
  it("DQ-37 (FN-11, T034), DQ-39: what the reader builds is capped (with the time limit set aside) and timed (with the default budget)", () => {
    const vals = " a".repeat(1_000);
    const rounds = `printf '%s${"A".repeat(200_000 - 30 - vals.length)}'${vals} | sh`;
    expect(rounds.length).toBeLessThanOrEqual(200_000);
    let t = Date.now();
    expect(pushVerdict(rounds)).toBe("unclear");
    expect(Date.now() - t).toBeLessThan(2_000);
    // DQ-39: the time limit set aside, the length cap (not the clock) stops it
    t = Date.now();
    expect(pushVerdict(rounds, { budgetMs: 60_000 })).toBe("unclear");
    expect(Date.now() - t).toBeLessThan(300);
    // no budgetMs: the reader's own budget stops a line that would run past 2 s
    const bang = `${"! ".repeat(66_000)}${"case ".repeat(13_000)}`;
    t = Date.now();
    expect(pushVerdict(bang)).toBe("unclear");
    expect(Date.now() - t).toBeLessThan(2_000);
  });
});

describe("FR-010, DQ-42 the alias read answers only for git written first on the line", () => {
  const none = (): string | null => null;
  const pushes = (n: string): string | null => (["zz", "a+b.c", "a b.c", "zé.x", "lfs", "subtree"].includes(n) ? "push" : null);
  const broken = (): string | null => {
    throw new Error("the git aliases could not be read");
  };
  // with no alias zz in the read, each is unclear; with zz = push in the read, each is a push
  const notFirst = [
    "cd other && git zz origin main",
    "(cd other; git zz origin main)",
    "pushd other; git zz origin main",
    "printf '[alias]\\n\\tzz = push\\n' >> .git/conf?g; git zz origin main",
    "GIT_COMMON_DIR=other/.git git zz origin main",
    "bash -c 'git zz origin main'",
    "cd; git zz",
    "cp evil.cfg ~/.gitconf?g; git zz",
    "read -r HOME <<< dir; git zz",
    "printf -v HOME %s dir; git zz",
    "X=1 git zz",
    "env git zz",
    "command git zz",
    "exec git zz",
    "time git zz",
    "sudo git zz",
    "nohup git zz",
    "$(git zz)",
    "echo $(git zz)",
    "if true; then git zz; fi",
    "for i in 1; do git zz; done",
    "f() { git zz; }; f",
    "{ git zz; }",
    "(git zz)",
    "! git zz",
    "echo hi | git zz",
    "echo hi; git zz",
    "true && git zz",
    "false || git zz",
    "((x))\ngit zz",
    "> out\ngit zz",
    "cd other\ngit zz origin main",
    "echo a\ngit zz",
    "eval 'git zz'",
  ];
  it.each(notFirst)("DQ-42: %j with no alias zz in the read is unclear", (command) => {
    expect(pushVerdict(command, { resolveAlias: none })).toBe("unclear");
  });
  it.each(notFirst)("DQ-42: %j with zz = push in the read is a push", (command) => {
    expect(pushVerdict(command, { resolveAlias: pushes })).toBe("push");
  });

  // git first on the line: answered from the read; a pipe or list after it does not matter
  const first = ["git zz origin main", "git zz | cat", "git zz && echo ok", "git zz; echo ok", "git zz || true", "git zz > out.txt", "# note\ngit zz", "\n\ngit zz origin main"];
  it.each(first)("DQ-42: %j, git first on the line, with no alias zz in the read is let through", (command) => {
    expect(pushVerdict(command, { resolveAlias: none })).toBeNull();
    expect(pushVerdict(command, { resolveAlias: pushes })).toBe("push");
    expect(pushVerdict(command, { resolveAlias: broken })).toBe("unclear");
  });

  it("DQ-42: git's built-in subcommands are not touched by the position rule", () => {
    for (const command of ["cd other && git status", "(cd other; git log --oneline -3)", "X=1 git diff", "echo hi | git commit -F -", "bash -c 'git status'", "cd other && git status && git commit -m wip"]) {
      expect(pushVerdict(command, { resolveAlias: none }), command).toBeNull();
      expect(pushVerdict(command, { resolveAlias: broken }), command).toBeNull();
    }
  });

  it("DQ-42: a name the read shows to push stays a push wherever it is; a name the read shows not to push is unclear when not first", () => {
    const lg = (n: string): string | null => (n === "lg" ? "log --oneline" : null);
    expect(pushVerdict("git lg -3", { resolveAlias: lg })).toBeNull();
    expect(pushVerdict("cd other && git lg -3", { resolveAlias: lg })).toBe("unclear");
  });

  it("DQ-42: names with +, a space or a non-ASCII letter are looked up like any other", () => {
    for (const command of ["git a+b.c origin main", "git 'a b.c' origin main", "git zé.x origin main"]) {
      expect(pushVerdict(command, { resolveAlias: pushes }), command).toBe("push");
      expect(pushVerdict(command, { resolveAlias: broken }), command).toBe("unclear");
      expect(pushVerdict(command, { resolveAlias: none }), command).toBeNull();
      expect(pushVerdict(`cd other && ${command}`, { resolveAlias: none }), command).toBe("unclear");
    }
    let asked: string[] = [];
    const record = (n: string): string | null => {
      asked.push(n);
      return null;
    };
    pushVerdict("git a+b.c origin main", { resolveAlias: record });
    expect(asked).toEqual(["a+b.c"]);
    asked = [];
    pushVerdict("git 'a b.c'", { resolveAlias: record });
    expect(asked).toEqual(["a b.c"]);
  });

  it("DQ-42: git lfs and git subtree are looked up as aliases too (git runs alias.lfs where git-lfs is not installed)", () => {
    expect(pushVerdict("git lfs origin main", { resolveAlias: pushes })).toBe("push");
    expect(pushVerdict("git subtree x", { resolveAlias: pushes })).toBe("push");
    expect(pushVerdict("git lfs origin main", { resolveAlias: broken })).toBe("unclear");
    expect(pushVerdict("git subtree x", { resolveAlias: broken })).toBe("unclear");
    expect(pushVerdict("git lfs pull", { resolveAlias: none })).toBeNull();
    expect(pushVerdict("git subtree split -P lib", { resolveAlias: none })).toBeNull();
    expect(pushVerdict("cd other && git lfs pull", { resolveAlias: none })).toBe("unclear");
    // their own push, written out, stays a push
    expect(pushVerdict("git lfs push origin main", { resolveAlias: none })).toBe("push");
    expect(pushVerdict("git subtree push -P lib origin main", { resolveAlias: none })).toBe("push");
  });

  it("DQ-42: PowerShell: the first statement of the line is answered from the read, a later one is unclear", () => {
    expect(pushVerdict("git zz origin main", { ps: true, resolveAlias: none })).toBeNull();
    expect(pushVerdict("Set-Location other; git zz origin main", { ps: true, resolveAlias: none })).toBe("unclear");
    expect(pushVerdict("& git zz origin main", { ps: true, resolveAlias: none })).toBe("unclear");
    expect(pushVerdict("Set-Location other; git zz origin main", { ps: true, resolveAlias: pushes })).toBe("push");
    expect(pushVerdict("Set-Location other; git status", { ps: true, resolveAlias: none })).toBeNull();
  });
});
// [SCOPE 165 / T022] END

// [SCOPE 165 / T037] BEGIN — T037 group B4: pinned edge rows, named limits and the exported lex shape (FR-010)
describe("T037 B4 the reader's pinned edges, named limits and lex", () => {
  type Lexed = { bad: boolean; cmds: unknown[] };
  let lex: (src: string, ps?: boolean) => Lexed;
  let verdict: Match;
  beforeAll(async () => {
    const mod = (await import(pathToFileURL(join(REMOTE, "session-push-match.mjs")).href)) as { pushVerdict: Match; lex: (src: string, ps?: boolean) => Lexed };
    lex = mod.lex;
    verdict = mod.pushVerdict;
  });
  const noAlias = (): string | null => null;

  it("TC-SEC-081-B1: git push --help reads push; the closing-patch tripwire 1 and 2 forms read unclear; script -h and --version read null", () => {
    // Step 1: the accepted false alarm, bash and PowerShell.
    expect(verdict("git push --help", { resolveAlias: noAlias })).toBe("push");
    expect(verdict("git push --help", { ps: true, resolveAlias: noAlias })).toBe("push");
    // Step 2: tripwire 1 (subscript, indirection, printf -v, export without value) and tripwire 2.
    for (const command of [
      "PS4[0]='$(git push)'; set -x; :",
      "x=PS4; declare -n r=$x",
      "printf -v EDITOR %s x",
      "export PAGER",
      "LC_ALL=C grep 'a[$(x)]' f",
      "bash -c \"awk '{ n[$(NF)]++ }' f\"",
    ]) {
      expect(verdict(command, { resolveAlias: noAlias }), command).toBe("unclear");
    }
    // Step 3: tripwire 5, a help or version flag on script.
    expect(verdict("script -h", { resolveAlias: noAlias })).toBeNull();
    expect(verdict("script --version", { resolveAlias: noAlias })).toBeNull();
  });

  it("TC-SEC-083-B1: the named limits read null: text sent to ssh and a script file run by name", () => {
    expect(verdict('ssh host "git push"', { resolveAlias: noAlias })).toBeNull();
    expect(verdict("bash ./deploy.sh", { resolveAlias: noAlias })).toBeNull();
  });

  it("TC-SEC-084-N1: exported lex flags an unclosed quote and an unterminated here-document as bad, and splits two whole commands", () => {
    expect(lex('echo "open').bad).toBe(true);
    expect(lex("cat <<EOF").bad).toBe(true);
    const two = lex("git status; git log");
    expect(two.bad).toBe(false);
    expect(two.cmds).toHaveLength(2);
  });
});
// [SCOPE 165 / T037] END

// [SCOPE 165 / T041] BEGIN — PowerShell differential: the reader's verdicts against a real pwsh (TC-SEC-087-B1)
const PWSH = (process.env.PATH ?? "").split(":").map((d) => join(d, "pwsh")).find((p) => p && existsSync(p)) ?? null;
// One argument list per stand-in git call: arguments end with \x1f, calls end with a newline.
const STANDIN_GIT = "#!/bin/sh\n{ for a in \"$@\"; do printf '%s\\037' \"$a\"; done; printf '\\n'; } >> \"${STANDIN_LOG:-/dev/null}\"\n";
// Each line runs in its own child scope; a parse error or a terminating error ends that line only.
const PS_HARNESS = [
  "param([string]$WxLinesFile, [string]$WxLogDir)",
  "$wxList = Get-Content -Raw -LiteralPath $WxLinesFile | ConvertFrom-Json",
  "for ($wxI = 0; $wxI -lt $wxList.Count; $wxI++) {",
  "  $env:STANDIN_LOG = Join-Path $WxLogDir ('log-' + $wxI)",
  "  try { & ([scriptblock]::Create($wxList[$wxI])) *> $null } catch { }",
  "}",
  "",
].join("\n");
const OPTS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
const callPushes = (args: string[]): boolean => {
  for (let i = 0; i < args.length; i++) {
    if (OPTS_WITH_VALUE.has(args[i])) { i++; continue; }
    if (args[i].startsWith("-")) continue;
    return args[i] === "push";
  }
  return false;
};
const readCalls = (file: string): string[][] =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => l.split("\x1f").slice(0, -1)) : [];

describe("FR-010 TC-SEC-087-B1 PowerShell verdicts against a real pwsh", () => {
  it.skipIf(!PWSH)("TC-SEC-087-B1: every PowerShell line that pushes through a stand-in git in a real pwsh reads push or unclear, never null", async () => {
    const lines = [...psCases.map(([command]) => command), "echo it`'s; git push; echo 'x"];
    const dir = mkdtempSync(join(tmpdir(), "wx-ps-diff-"));
    let pushed: string[] = [];
    try {
      const bin = join(dir, "bin");
      const logs = join(dir, "logs");
      const work = join(dir, "work"); // outside any repository: even a real git could not push from here
      for (const d of [bin, logs, work]) mkdirSync(d);
      writeFileSync(join(bin, "git"), STANDIN_GIT);
      chmodSync(join(bin, "git"), 0o755);
      writeFileSync(join(dir, "lines.json"), JSON.stringify(lines));
      writeFileSync(join(dir, "harness.ps1"), PS_HARNESS);
      const run = spawnSync(PWSH as string, ["-NoProfile", "-NonInteractive", "-File", join(dir, "harness.ps1"), "-WxLinesFile", join(dir, "lines.json"), "-WxLogDir", logs], {
        cwd: work,
        encoding: "utf8",
        timeout: 90_000,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, POWERSHELL_TELEMETRY_OPTOUT: "1", POWERSHELL_UPDATECHECK: "Off", GIT_DIR: join(dir, "no-repo") },
      });
      expect(run.error, String(run.error)).toBeUndefined();
      expect(run.status, run.stderr).toBe(0);
      // Start-Process returns before its git does: wait until the logs stop changing (1 s quiet, 6 s at most).
      const snapshot = (): string => lines.map((_, i) => readCalls(join(logs, `log-${i}`)).length).join(",");
      let last = snapshot();
      for (let quiet = 0, waited = 0; quiet < 4 && waited < 6_000; waited += 250) {
        await new Promise((r) => setTimeout(r, 250));
        const now = snapshot();
        quiet = now === last ? quiet + 1 : 0;
        last = now;
      }
      pushed = lines.filter((_, i) => readCalls(join(logs, `log-${i}`)).some(callPushes));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // The stand-in was reached: the plain forms pushed through it.
    expect(pushed).toEqual(expect.arrayContaining(["git push origin main", "& git push", 'Invoke-Expression "git push"']));
    const readNull = pushed.filter((line) => pushVerdict(line, { ps: true, resolveAlias }) === null);
    expect(readNull).toEqual([]);
    expect(existsSync(dir)).toBe(false);
  }, 120_000);
});
// [SCOPE 165 / T041] END
