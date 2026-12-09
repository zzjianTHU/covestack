"""One request per transport. A detached supervisor owns the CLI and its journal."""
import base64
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import stat
import signal
import subprocess
import sys
import tempfile
import time


_nvm_bins = sorted((Path.home() / ".nvm/versions/node").glob("*/bin"), reverse=True)
os.environ["PATH"] = os.pathsep.join([
    str(Path.home() / ".local/bin"),
    str(Path.home() / ".claude/local"),
    str(Path.home() / ".npm-global/bin"),
    *(str(p) for p in _nvm_bins),
    os.environ.get("PATH", os.defpath),
    "/opt/homebrew/bin", "/usr/local/bin",
])

BUNDLE_BINARIES = {
    "claude": [str(Path.home() / ".claude/local/claude")],
    "codex": [f"/Applications/{app}.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
              for app in ("ChatGPT", "Codex")],
    "gemini": [f"/Applications/{app}.app/Contents/Helpers/agy" for app in ("Gemini", "Antigravity")],
}


def git(repo, *args):
    return subprocess.check_output(["git", "-C", str(repo), *args], text=True,
                                   stderr=subprocess.PIPE).rstrip()


def write_state(folder, **state):
    with tempfile.NamedTemporaryFile(mode="w", dir=folder, delete=False) as f:
        json.dump(state, f)
    os.replace(f.name, folder / "state.json")


def probe(repo, engines):
    result = dict(ok=False, status="degraded", engines=[], checkedAt=int(time.time()*1000))
    if not repo.is_dir():
        return dict(result, category="repo_missing", message="Repository directory missing")
    try:
        root = git(repo, "rev-parse", "--show-toplevel")
        branch = git(repo, "rev-parse", "--abbrev-ref", "HEAD")
        sha = git(repo, "rev-parse", "--verify", "HEAD^{commit}")
    except (OSError, subprocess.SubprocessError):
        return dict(result, category="not_git_repo", message="No checked-out Git commit")
    for kind, names in engines.items():
        names = list(dict.fromkeys([*names, *BUNDLE_BINARIES.get(kind, [])]))
        binary = next((shutil.which(n) for n in names if shutil.which(n)), None)
        available = bool(binary) or kind in ("mock", "api")
        signed = available
        version = None
        if binary:
            try:
                version = subprocess.run([binary, "--version"], capture_output=True, text=True,
                                         timeout=4).stdout.strip()[:160]
                if kind == "codex":
                    signed = subprocess.run([binary, "login", "status"], capture_output=True,
                                            timeout=4).returncode == 0
                elif kind == "claude":
                    auth_run = subprocess.run([binary, "auth", "status"], capture_output=True,
                                              text=True, timeout=5)
                    raw_auth = auth_run.stdout.strip()
                    if raw_auth:
                        try:
                            signed = json.loads(raw_auth).get("loggedIn") is not False
                        except ValueError:
                            signed = auth_run.returncode == 0
                    else:
                        signed = auth_run.returncode == 0
            except (OSError, subprocess.TimeoutExpired):
                signed = False
        result["engines"].append(dict(engineType=kind, available=available, signedIn=signed,
                                      binaryPath=binary, version=version))
    ok = any(e["signedIn"] for e in result["engines"])
    return dict(result, ok=ok, category="ok" if ok else "engine_unavailable",
                message="Ready" if ok else "No available engine", status="online" if ok else "degraded",
                repoRoot=root, branch=branch, headSha=sha)


def identifier(value):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,120}", value):
        raise ValueError("Invalid resource identifier")
    return value


def prepare(repo, tree, spec):
    sha = spec["baseCommitSha"]
    if not re.fullmatch(r"[a-fA-F0-9]{40}|[a-fA-F0-9]{64}", sha):
        raise ValueError("Invalid base commit")
    branch = "cove/" + tree.name[3:] if tree.name.startswith("wt-fanout-") else "cove/" + tree.name
    if not tree.exists():
        if spec.get("requireExisting"):
            raise ValueError("Source worktree is no longer available")
        args = ["-b", branch] if spec["permission"] == "worktree_write" else ["--detach"]
        git(repo, "worktree", "add", "--quiet", *args, str(tree), sha)
    return dict(path=str(tree), branchName=branch, headCommitSha=git(tree, "rev-parse", "HEAD"))


def diff(tree, spec):
    base = spec["baseCommitSha"]
    tracked = git(tree, "diff", "--no-ext-diff", base, "--")
    stats = git(tree, "diff", "--numstat", base, "--").splitlines()
    for name in git(tree, "ls-files", "--others", "--exclude-standard", "-z").split("\0"):
        if name:
            tracked += "\n" + subprocess.run(["git", "diff", "--no-index", "--", "/dev/null", name],
                                             cwd=tree, text=True, errors="replace", capture_output=True).stdout
            stats.append("0\t0\t" + name)
    counts = [s.split("\t") for s in stats]
    return dict(worktreeId=tree.name, branchName="cove/"+tree.name, filesChanged=len(stats),
                insertions=sum(int(x[0]) for x in counts if x[0].isdigit()),
                deletions=sum(int(x[1]) for x in counts if x[1].isdigit()), statusText=git(tree,"status","--short"),
                diffText=tracked[:200000], truncated=len(tracked)>200000)


def hunks(raw, status):
    result = []
    for line in raw.split("\n"):
        match = re.match(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", line)
        if match:
            old, count_old, new, count_new = (int(x or 1) for x in match.groups())
            result.append(dict(header=line, oldStart=old, oldLines=count_old,
                               newStart=new, newLines=count_new, lines=[]))
        elif result and line[:1] in (" ", "+", "-"):
            prefix = line[0]
            item = dict(type={"+": "add", "-": "del", " ": "context"}[prefix], content=line[1:])
            if prefix != "+":
                item["oldLine"] = old
                old += 1
            if prefix != "-":
                item["newLine"] = new
                new += 1
            result[-1]["lines"].append(item)
    if status in ("A", "U"):
        if not result:
            result.append(dict(oldStart=0, oldLines=0, newStart=1, newLines=0, lines=[]))
        result[0]["header"] = "@@ -0,0 +1,%d @@" % result[0]["newLines"]
    return result


def private_index(tree, tmp):
    objects = Path(tmp) / "objects"
    objects.mkdir()
    index = Path(tmp) / "index"
    shutil.copyfile(tree / git(tree, "rev-parse", "--git-path", "index"), index)
    return dict(os.environ, GIT_INDEX_FILE=str(index), GIT_LITERAL_PATHSPECS="1",
                GIT_OBJECT_DIRECTORY=str(objects),
                GIT_ALTERNATE_OBJECT_DIRECTORIES=str((tree / git(tree, "rev-parse", "--git-path", "objects")).resolve()))


def import_patch(tree, spec):
    patch = base64.b64decode(spec["patch"], validate=True)
    if hashlib.sha256(patch).hexdigest() != spec["patchDigest"]:
        raise ValueError("Patch digest mismatch")
    if git(tree, "rev-parse", "HEAD") != spec["baseCommitSha"] or git(tree, "status", "--porcelain"):
        raise ValueError("Import requires a clean checkout at the pinned base")
    if patch:
        # Apply against Git blobs, independent of checkout filters and CRLF settings.
        with tempfile.TemporaryDirectory() as tmp:
            env = private_index(tree, tmp)
            def run(*args, data=None):
                return subprocess.run(["git", *args], cwd=tree, env=env, input=data,
                                      stdout=subprocess.PIPE, check=True).stdout
            run("apply", "--cached", "--binary", "--whitespace=nowarn", "-", data=patch)
            state = run("write-tree").strip().decode()
            names = run("diff", "--cached", "--diff-filter=AMT", "--no-renames",
                        "--name-only", "-z", "HEAD").split(b"\0")[:-1]
            shutil.copyfile(tree / git(tree, "rev-parse", "--git-path", "index"), env["GIT_INDEX_FILE"])
            run("read-tree", "-u", "-m", "HEAD", state)
            for name in names:
                dest = tree / os.fsdecode(name)
                if stat.S_ISREG(dest.lstat().st_mode):
                    # checkout may have invoked a smudge filter; restore exact source bytes.
                    content = run("cat-file", "blob", state + ":" + os.fsdecode(name))
                    if dest.read_bytes() != content:
                        dest.write_bytes(content)
        # A source commit may add an explicitly tracked, ignored file. Preserve
        # its visibility to subsequent reviews without staging untracked files.
        tracked = spec.get("trackedAdditions", [])
        if tracked:
            if any(Path(n).is_absolute() or ".." in Path(n).parts for n in tracked):
                raise ValueError("Invalid tracked path")
            subprocess.run(["git", "--literal-pathspecs", "add", "-f", "--pathspec-from-file=-",
                            "--pathspec-file-nul"], cwd=tree, check=True,
                           input=b"".join(os.fsencode(n)+b"\0" for n in tracked))
    return dict(ok=True)


def patch_data(tree, spec, op):
    # Materialize the working state in a private index. The real index (including
    # partially staged files) stays intact. Git owns path quoting, modes and symlinks.
    sha = spec.get("baseCommitSha") or git(tree, "merge-base", "HEAD", spec.get("baseBranch") or "HEAD")
    if not re.fullmatch(r"[a-fA-F0-9]{40}|[a-fA-F0-9]{64}", sha):
        raise ValueError("Invalid base commit")
    with tempfile.TemporaryDirectory() as tmp:
        env = private_index(tree, tmp)
        def run(*args):
            return subprocess.check_output(["git", "-C", str(tree), *args], env=env)
        untracked = set(run("ls-files", "--others", "--exclude-standard", "-z").split(b"\0")[:-1])
        run("add", "-A", "--", ".")
        # Freeze both manifest and patches against the same immutable tree.
        state = run("write-tree").strip().decode()
        args = ["diff", "--unified=3", "--diff-algorithm=myers", "--no-ext-diff", "--no-textconv", "--find-renames", "--no-color",
                "--src-prefix=a/", "--dst-prefix=b/"]
        def diff_bytes(*flags, paths=()):
            return run(*args, *flags, sha, state, "--", *paths)
        names = iter(diff_bytes("--name-status", "-z").split(b"\0")[:-1])
        counts = iter(diff_bytes("--numstat", "-z").split(b"\0")[:-1])
        files = []
        binaries = set()
        def add_entry(path, source, kind, added, removed):
            if added == b"-":
                binaries.add(path)
            files.append(dict(path=path, oldPath=source, status=kind,
                              insertions=int(added) if added.isdigit() else 0,
                              deletions=int(removed) if removed.isdigit() else 0))

        for code in names:
            name = next(names)
            old = None
            status = chr(code[0])
            if status == "R":
                old, name = os.fsdecode(name), next(names)
            ins, rem, target = next(counts).split(b"\t", 2)
            if not target:
                next(counts)
                next(counts)
            label = os.fsdecode(name)
            if status == "R" and name in untracked:
                # Similarity in the private index alone does not make a new,
                # untracked path a tracked rename. Expose its entire add hunk.
                for path, kind in ((old, "D"), (label, "U")):
                    added, removed, _ = diff_bytes("--no-renames", "--numstat", "-z",
                                                   paths=[path]).split(b"\t", 2)
                    add_entry(path, None, kind, added, removed)
            else:
                kind = "U" if name in untracked and status == "A" else "M" if status == "T" else status
                add_entry(label, old, kind, ins, rem)
        files.sort(key=lambda f: os.fsencode(f["path"]))
        head = git(tree, "rev-parse", "HEAD")
        if op == "diff_files":
            return dict(worktreeId=spec["treeId"], branchName=git(tree,"rev-parse","--abbrev-ref","HEAD"),
                        headCommitSha=head, baseCommitSha=sha, files=files, totalFiles=len(files),
                        totalInsertions=sum(f["insertions"] for f in files),
                        totalDeletions=sum(f["deletions"] for f in files))
        if op == "diff_file":
            name = spec["path"]
            if Path(name).is_absolute() or ".." in Path(name).parts:
                raise ValueError("Invalid relative path")
            entry = next((f for f in files if f["path"] == name), None)
            if not entry:
                return False
            paths = [name] if not entry["oldPath"] else [entry["oldPath"],name]
            raw = diff_bytes(paths=paths).decode("utf-8","replace")
            binary = name in binaries
            return dict(**entry, worktreeId=spec["treeId"], isBinary=binary, rawPatch=raw,
                        hunks=[] if binary else hunks(raw, entry["status"]))
        # Git clean filters can normalize content. Pin the on-disk blob for each
        # changed regular file so the ferry also preserves CRLF and smudged bytes.
        for entry in files:
            if entry["status"] == "D":
                continue
            name = entry["path"]
            file = tree / name
            mode = file.lstat().st_mode
            if stat.S_ISREG(mode):
                blob = run("hash-object", "-w", "--no-filters", "--", name).strip().decode()
                run("update-index", "--cacheinfo", "100755" if mode & stat.S_IXUSR else "100644", blob, name)
        state = run("write-tree").strip().decode()
        patch = diff_bytes("--binary", "--full-index")
        return dict(patch=base64.b64encode(patch).decode(), patchDigest=hashlib.sha256(patch).hexdigest(),
                    baseCommitSha=sha, sourceHeadSha=head, filesChanged=[f["path"] for f in files],
                    trackedAdditions=[f["path"] for f in files if f["status"] in ("A", "R")
                                      and os.fsencode(f["path"]) not in untracked])


API_WORKER_SOURCE = r'''import json, os, re, subprocess, sys, urllib.error, urllib.request, uuid
from pathlib import Path

spec = json.loads(Path(sys.argv[1]).read_text())
try:
    os.unlink(sys.argv[1])
except OSError:
    pass

root = Path(spec["cwd"]).resolve()
env_vars = spec["engine"].get("envVars") or {}
base_url = (env_vars.get("COVE_API_BASE_URL") or spec["engine"].get("binaryPath") or "").strip().rstrip("/")
fmt = (env_vars.get("COVE_API_FORMAT") or ("anthropic" if "anthropic.com" in base_url else "openai")).lower()
api_key = (env_vars.get("COVE_API_KEY") or "").strip()
if not api_key and env_vars.get("COVE_API_KEY_ENV"):
    api_key = os.environ.get(env_vars["COVE_API_KEY_ENV"], "").strip()
model = spec.get("model") if spec.get("model") not in (None, "", "default") else spec["engine"].get("defaultModel", "default")
readonly = spec.get("permission") == "read_only"
resume = spec.get("resumeSessionId") or ""
sess_id = resume if resume.startswith("cove-api-") else f"cove-api-{uuid.uuid4()}"

def emit(**obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)

emit(type="session_id", sessionId=sess_id)

hist_dir = Path.home() / ".coveworker-api-sessions"
hist_file = hist_dir / f"{re.sub(r'[^a-zA-Z0-9_-]', '', sess_id)}.json"
history = []
if resume.startswith("cove-api-") and hist_file.is_file():
    try:
        saved = json.loads(hist_file.read_text())
        if saved.get("apiFormat") == fmt and isinstance(saved.get("messages"), list):
            history = saved["messages"][-24:]
    except Exception:
        history = []

def save_hist(msgs):
    try:
        hist_dir.mkdir(parents=True, exist_ok=True)
        hist_file.write_text(json.dumps({"apiFormat": fmt, "messages": msgs[-30:]}, ensure_ascii=False))
        os.chmod(hist_file, 0o600)
    except OSError:
        pass

def safe_path(rel):
    p = (root / (rel or ".")).resolve()
    if p != root and root not in p.parents:
        raise ValueError(f"Path escapes workspace: {rel}")
    return p

IGNORED = {".git", "node_modules", "dist", ".next", "target", "__pycache__"}

TOOLS = [
    {"name": "list_files", "description": "List files inside workspace.",
     "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "maxDepth": {"type": "integer"}}}},
    {"name": "read_file", "description": "Read text file inside workspace.",
     "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "startLine": {"type": "integer"}, "endLine": {"type": "integer"}}, "required": ["path"]}},
    {"name": "search_files", "description": "Search regex pattern in workspace files.",
     "parameters": {"type": "object", "properties": {"pattern": {"type": "string"}, "path": {"type": "string"}}, "required": ["pattern"]}},
]
if not readonly:
    TOOLS += [
        {"name": "write_file", "description": "Create or overwrite file inside workspace.",
         "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}}, "required": ["path", "content"]}},
        {"name": "edit_file", "description": "Replace exact text in existing file.",
         "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "oldText": {"type": "string"}, "newText": {"type": "string"}}, "required": ["path", "oldText", "newText"]}},
        {"name": "run_command", "description": "Run shell command in workspace.",
         "parameters": {"type": "object", "properties": {"command": {"type": "string"}}, "required": ["command"]}},
    ]

def run_tool(name, args):
    try:
        if name == "list_files":
            target = safe_path(args.get("path", "."))
            max_d = max(1, min(4, int(args.get("maxDepth") or 2)))
            out = []
            def walk(d, depth):
                if depth > max_d or len(out) >= 300: return
                for child in sorted(d.iterdir(), key=lambda x: x.name):
                    if child.name in IGNORED: continue
                    rel = str(child.relative_to(root))
                    if child.is_dir():
                        out.append(rel + "/")
                        walk(child, depth + 1)
                    else:
                        out.append(rel)
            if target.is_dir(): walk(target, 1)
            return "\n".join(out) if out else "(empty)"
        if name == "read_file":
            target = safe_path(args.get("path", ""))
            if not target.is_file(): return f"Error: File not found: {args.get('path')}"
            lines = target.read_text(errors="replace").splitlines()
            s = max(1, int(args.get("startLine") or 1))
            e = min(len(lines), int(args.get("endLine") or len(lines)))
            txt = "\n".join(f"{s+i}: {ln}" for i, ln in enumerate(lines[s-1:e]))
            return txt[:32000]
        if name == "search_files":
            target = safe_path(args.get("path", "."))
            pat = re.compile(str(args.get("pattern") or ""), re.I)
            hits = []
            files = [target] if target.is_file() else [p for p in target.rglob("*") if p.is_file() and not any(part in IGNORED for part in p.relative_to(root).parts)]
            for fp in files:
                if len(hits) >= 120 or fp.stat().st_size > 512000: continue
                for idx, ln in enumerate(fp.read_text(errors="replace").splitlines(), 1):
                    if pat.search(ln):
                        hits.append(f"{fp.relative_to(root)}:{idx}: {ln[:200]}")
                        if len(hits) >= 120: break
            return "\n".join(hits) if hits else "No matches found."
        if readonly:
            return f"Error: Tool {name} disabled in read_only mode."
        if name == "write_file":
            target = safe_path(args.get("path", ""))
            target.parent.mkdir(parents=True, exist_ok=True)
            content = str(args.get("content") or "")
            target.write_text(content)
            return f"Wrote {len(content)} chars to {target.relative_to(root)}"
        if name == "edit_file":
            target = safe_path(args.get("path", ""))
            if not target.is_file(): return f"Error: File not found: {args.get('path')}"
            cur = target.read_text()
            old_t, new_t = str(args.get("oldText") or ""), str(args.get("newText") or "")
            if not old_t or old_t not in cur: return "Error: oldText not found verbatim."
            target.write_text(cur.replace(old_t, new_t, 1))
            return f"Updated {target.relative_to(root)}"
        if name == "run_command":
            proc = subprocess.run(str(args.get("command") or ""), shell=True, cwd=str(root),
                                  capture_output=True, text=True, timeout=30)
            combined = "\n".join(x for x in [proc.stdout.strip(), f"[stderr]\n{proc.stderr.strip()}" if proc.stderr.strip() else "", f"[exit {proc.returncode}]"] if x)
            return combined[:16000]
    except Exception as exc:
        return f"Error: {exc}"
    return f"Error: Unknown tool {name}"

sys_prompt = "\n\n".join([
    spec.get("systemPrompt") or "You are a senior software engineering agent working inside a repository.",
    f"Workspace root: {root}",
    "READ-ONLY mode: inspect code and provide engineering analysis." if readonly else "Use tools to inspect, edit, write files, and verify changes inside this workspace.",
])

def post_json(url, headers, payload):
    req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        body = err.read().decode("utf-8", "replace")[:320]
        if err.code == 429 or re.search(r"rate.?limit|quota|overloaded", body, re.I):
            emit(type="rate_limit", message=body, cooldownMs=300000)
        raise RuntimeError(f"API HTTP {err.code}: {body}")

if fmt == "anthropic":
    url = base_url if base_url.endswith("/messages") else (f"{base_url}/messages" if base_url.endswith("/v1") else f"{base_url}/v1/messages")
    headers = {"Content-Type": "application/json", "anthropic-version": "2023-06-01", "User-Agent": "CoveStack/1.0"}
    if api_key:
        headers["x-api-key"] = api_key
        headers["Authorization"] = f"Bearer {api_key}"
    msgs = [*history, {"role": "user", "content": spec["prompt"]}]
    ant_tools = [{"name": t["name"], "description": t["description"], "input_schema": t["parameters"]} for t in TOOLS]
    for _ in range(20):
        data = post_json(url, headers, {"model": model, "max_tokens": 8192, "system": sys_prompt, "tools": ant_tools, "messages": msgs})
        u = data.get("usage") or {}
        if u:
            emit(type="usage", inputTokens=int(u.get("input_tokens") or 0)+int(u.get("cache_creation_input_tokens") or 0), outputTokens=int(u.get("output_tokens") or 0))
        blocks = data.get("content") or []
        msgs.append({"role": "assistant", "content": blocks})
        calls = []
        for b in blocks:
            if b.get("type") == "thinking" and b.get("thinking"):
                emit(type="trace_step", kind="thinking", label="思考过程", detail=b["thinking"][:400])
            elif b.get("type") == "text" and b.get("text"):
                emit(type="text_delta", delta=b["text"])
            elif b.get("type") == "tool_use":
                calls.append(b)
        if not calls:
            save_hist(msgs)
            break
        results = []
        for c in calls:
            inp = c.get("input") or {}
            emit(type="trace_step", kind="tool", label=c["name"], detail=str(inp.get("path") or inp.get("command") or inp.get("pattern") or "")[:140])
            out = run_tool(c["name"], inp)
            emit(type="tool_output", toolName=c["name"], rawOutput=out)
            results.append({"type": "tool_result", "tool_use_id": c["id"], "content": out})
        msgs.append({"role": "user", "content": results})
else:
    url = base_url if base_url.endswith("/chat/completions") else (f"{base_url}/chat/completions" if re.search(r"/v\d+(?:beta)?(?:/openai)?$", base_url, re.I) else f"{base_url}/v1/chat/completions")
    headers = {"Content-Type": "application/json", "User-Agent": "CoveStack/1.0"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    msgs = [{"role": "system", "content": sys_prompt}, *[m for m in history if m.get("role") != "system"], {"role": "user", "content": spec["prompt"]}]
    oa_tools = [{"type": "function", "function": t} for t in TOOLS]
    for _ in range(20):
        data = post_json(url, headers, {"model": model, "messages": msgs, "tools": oa_tools})
        u = data.get("usage") or {}
        if u:
            emit(type="usage", inputTokens=int(u.get("prompt_tokens") or 0), outputTokens=int(u.get("completion_tokens") or 0))
        msg = (data.get("choices") or [{}])[0].get("message") or {}
        if msg.get("reasoning_content"):
            emit(type="trace_step", kind="thinking", label="思考过程", detail=str(msg["reasoning_content"])[:400])
        if msg.get("content"):
            emit(type="text_delta", delta=msg["content"])
        calls = msg.get("tool_calls") or []
        msgs.append({"role": "assistant", "content": msg.get("content"), **({"tool_calls": calls} if calls else {})})
        if not calls:
            save_hist([m for m in msgs if m.get("role") != "system"])
            break
        for c in calls:
            fn = c.get("function") or {}
            try:
                inp = json.loads(fn.get("arguments") or "{}")
            except ValueError:
                inp = {}
            emit(type="trace_step", kind="tool", label=fn.get("name", "tool"), detail=str(inp.get("path") or inp.get("command") or inp.get("pattern") or "")[:140])
            out = run_tool(fn.get("name", ""), inp)
            emit(type="tool_output", toolName=fn.get("name", "tool"), rawOutput=out)
            msgs.append({"role": "tool", "tool_call_id": c.get("id", ""), "content": out})
'''


def command(tree, s, folder=None):
    engine = s["engine"]
    kind = engine["type"]
    binary = engine["binaryPath"]
    prompt = s.get("systemPrompt", "") + "\n" + s["prompt"] if s.get("systemPrompt") else s["prompt"]
    resume = s.get("resumeSessionId")
    readonly = s["permission"] == "read_only" or s.get("permissionPreset") == "read_only"
    if kind == "mock":
        return [sys.executable, "-uc", "import json,sys; print(json.dumps({'type':'text_delta','delta':sys.argv[1]})); print(json.dumps({'type':'usage','inputTokens':1,'outputTokens':1}))", s["prompt"]]
    if kind == "api":
        work_folder = folder or Path(tempfile.mkdtemp(prefix="cove-api-"))
        script_file = work_folder / "api_worker.py"
        spec_file = work_folder / "api_spec.json"
        script_file.write_text(API_WORKER_SOURCE)
        spec_file.write_text(json.dumps(dict(s, cwd=str(tree)), ensure_ascii=False))
        os.chmod(spec_file, 0o600)
        return [sys.executable, "-u", str(script_file), str(spec_file)]
    if kind == "claude":
        args = [binary, "-p", s["prompt"], "--output-format", "stream-json",
                "--verbose", "--include-partial-messages"]
        if s.get("model") not in (None, "", "default"):
            args += ["--model", s["model"]]
        effort = s.get("effort")
        if effort:
            args += ["--effort", effort]
        if s.get("systemPrompt"):
            args += ["--append-system-prompt", s["systemPrompt"]]
        if resume:
            args += ["--resume", resume]
        if s.get("mcpHttpUrl") and folder is not None:
            mcp_file = folder / "mcp.json"
            mcp_file.write_text(json.dumps({"mcpServers": {"coveworker": {"type": "http", "url": s["mcpHttpUrl"]}}}))
            args += ["--mcp-config", str(mcp_file)]
        args += (["--permission-mode", "plan", "--disallowedTools", "Write,Edit,MultiEdit,NotebookEdit"]
                 if readonly else ["--dangerously-skip-permissions"])
        return args
    if kind == "codex":
        sandbox = "read-only" if readonly else "workspace-write"
        args = ([binary, "exec", "resume", "--json", "--skip-git-repo-check", "-c", "notify=[]",
                 "-c", "sandbox_mode="+json.dumps(sandbox)] if resume else
                [binary, "exec", "--json", "--cd", str(tree), "--sandbox", sandbox, "--skip-git-repo-check",
                 "-c", "notify=[]"])
        if s.get("mcpHttpUrl"):
            args += ["-c", "mcp_servers.coveworker.enabled=true",
                     "-c", "mcp_servers.coveworker.url="+json.dumps(s["mcpHttpUrl"])]
        if s.get("model") not in (None, "default"):
            args += ["--model", s["model"]]
        if s.get("effort"):
            args += ["-c", "model_reasoning_effort=" + json.dumps(s["effort"])]
        return args + ([resume] if resume else []) + [prompt]
    if kind == "gemini":
        model_args = ["--model", s["model"]] if s.get("model") not in (None, "", "default") else []
        if "agy" not in Path(binary).name.lower():
            return ([binary, "-p", prompt, "--output-format", "stream-json"] +
                    model_args + (["--approval-mode", "plan"] if readonly else []) + (["--resume", resume] if resume else []))
        settings = dict(permissions=dict(allow=["read_file", "list_directory", "grep_search"],
                                         deny=["write_file", "replace", "run_shell_command"]) if readonly else {})
        if s.get("mcpHttpUrl"):
            settings["mcpServers"] = {"coveworker": {"url": s["mcpHttpUrl"]}}
        return [binary, "-p", prompt, "--output-format", "stream-json", "--add-dir", str(tree),
                "--mode", "auto", "--settings", json.dumps(settings)] + model_args + (["--conversation", resume] if resume else [])
    raise ValueError("engine_unavailable: unsupported remote engine")


def supervise(folder, repo, tree, spec):
    seq = 0
    def emit(event):
        nonlocal seq
        seq += 1
        with (folder / "events.jsonl").open("a") as f:
            f.write(json.dumps(dict(event, seq=seq))+"\n")

    proc = None
    text = ""
    terminal = {"type": "failed", "message": "Worker exited"}
    try:
        prepare(repo, tree, spec)
        if (folder / "cancel").exists():
            raise RuntimeError("aborted")
        env = dict(os.environ, **(spec["engine"].get("envVars") or {}))
        env["COVE_MCP_URL"] = spec.get("mcpHttpUrl") or ""
        proc = subprocess.Popen(command(tree, spec, folder), cwd=tree, env=env, start_new_session=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
        write_state(folder, pgid=proc.pid, status="running")
        if (folder / "cancel").exists():
            os.killpg(proc.pid, signal.SIGTERM)
        emit(dict(type="trace_step", label="Engine started", kind="info"))
        seen_session = None
        saw_stream_delta = False
        for line in proc.stdout:
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if not isinstance(e, dict):
                continue
            kind = e.get("type")
            event = e.get("event")
            if isinstance(e.get("session_id"), str) and e["session_id"] and e["session_id"] != seen_session and event != "init" and kind != "init":
                seen_session = e["session_id"]
                emit(dict(type="session_id", sessionId=seen_session))
            if event == "init":
                session = e.get("conversation_id") or e.get("session_id")
                if session and session != seen_session:
                    seen_session = session
                    emit(dict(type="session_id", sessionId=session))
                continue
            elif event == "step_update":
                step = e.get("step_update", {})
                step_type = step.get("step_type")
                if step_type == "agent_response" and step.get("text_delta"):
                    e = dict(type="text_delta", delta=step["text_delta"])
                elif step_type and step_type not in ("agent_response", "user_input", "thinking", "thought") and step.get("state") in ("RUNNING", "DONE"):
                    e = dict(type="trace_step", label=step.get("tool_name") or step_type, detail=step.get("command"))
            elif event == "result":
                res = e.get("result", {})
                if res.get("conversation_id") and res["conversation_id"] != seen_session:
                    seen_session = res["conversation_id"]
                    emit(dict(type="session_id", sessionId=res["conversation_id"]))
                usage = res.get("usage")
                if usage:
                    emit(dict(type="usage", inputTokens=max(0, usage.get("input_tokens", 0)-usage.get("cache_read_tokens", 0)),
                              outputTokens=usage.get("output_tokens", 0)))
                if not text and res.get("response"):
                    text = res["response"]
                    emit(dict(type="text_delta", delta=text))
                if res.get("status") == "ERROR" or res.get("is_error"):
                    raise RuntimeError(res.get("error") or res.get("response") or "agy error")
                continue
            elif kind == "stream_event" and isinstance(e.get("event"), dict):
                ev = e["event"]
                delta = ev.get("delta") if isinstance(ev.get("delta"), dict) else {}
                if ev.get("type") == "content_block_delta" and delta.get("type") == "text_delta" and delta.get("text"):
                    saw_stream_delta = True
                    e = dict(type="text_delta", delta=delta["text"])
                else:
                    continue
            elif kind == "assistant" and isinstance(e.get("message"), dict):
                for block in (e["message"].get("content") or []):
                    if not isinstance(block, dict):
                        continue
                    btype = block.get("type")
                    if btype == "thinking" and isinstance(block.get("thinking"), str) and block["thinking"].strip():
                        emit(dict(type="trace_step", kind="thinking", label="思考过程",
                                  detail=block["thinking"].strip()[:400]))
                    elif btype == "tool_use":
                        tname = str(block.get("name") or "tool")
                        tinp = block.get("input") if isinstance(block.get("input"), dict) else {}
                        if tname == "TodoWrite" and isinstance(tinp.get("todos"), list):
                            items = [dict(id=f"plan-{idx}", label=str(t.get("content") or t.get("label") or "").strip(),
                                          status=t.get("status") if t.get("status") in ("pending", "in_progress", "completed") else "pending")
                                     for idx, t in enumerate(tinp["todos"]) if isinstance(t, dict) and str(t.get("content") or t.get("label") or "").strip()]
                            if items:
                                emit(dict(type="plan_update", items=items))
                        else:
                            emit(dict(type="trace_step", kind="tool", label=tname,
                                      detail=json.dumps(tinp, ensure_ascii=False)[:240]))
                    elif btype == "text" and isinstance(block.get("text"), str) and block["text"] and not saw_stream_delta:
                        text += block["text"]
                        emit(dict(type="text_delta", delta=block["text"]))
                continue
            elif kind == "result":
                usage = e.get("usage") if isinstance(e.get("usage"), dict) else {}
                if usage:
                    in_tok = int(usage.get("input_tokens") or 0) + int(usage.get("cache_creation_input_tokens") or 0)
                    out_tok = int(usage.get("output_tokens") or 0)
                    emit(dict(type="usage", inputTokens=in_tok, outputTokens=out_tok))
                res_text = e.get("result") if isinstance(e.get("result"), str) else ""
                if not text and res_text and not e.get("is_error"):
                    text = res_text
                    emit(dict(type="text_delta", delta=res_text))
                if e.get("is_error"):
                    err_msg = res_text or "Claude execution error"
                    if re.search(r"rate.?limit|429|usage.?limit|quota", err_msg, re.I):
                        emit(dict(type="rate_limit", message=err_msg, cooldownMs=300000))
                    raise RuntimeError(err_msg)
                continue
            elif kind == "thread.started":
                e = dict(type="session_id", sessionId=e["thread_id"])
            elif kind == "turn.completed":
                usage = e.get("usage", {})
                e = dict(type="usage", inputTokens=usage.get("input_tokens",0), outputTokens=usage.get("output_tokens",0))
            elif kind == "item.completed":
                item = e.get("item", {})
                e = (dict(type="text_delta", delta=item.get("text","")) if item.get("type")=="agent_message"
                     else dict(type="trace_step", label=item.get("type","tool"), detail=item.get("command")))
            elif kind == "init":
                e = dict(type="session_id", sessionId=e.get("session_id"))
            elif kind == "message" and e.get("role") == "assistant":
                e = dict(type="text_delta", delta=e.get("content",""))
            if e.get("type") in ("session_id","text_delta","trace_step","plan_update","tool_output","usage","rate_limit"):
                emit(e)
                if e["type"]=="text_delta":
                    text += e["delta"]
        if proc.wait() or (folder / "cancel").exists():
            raise RuntimeError("aborted" if (folder / "cancel").exists() else "Engine exited unsuccessfully")
        terminal = dict(type="completed", finalText=text, headCommitSha=git(tree, "rev-parse", "HEAD"))
    except Exception as exc:
        terminal.update(message=str(exc), finalText=text)
        if tree.is_dir():
            try:
                terminal["headCommitSha"] = git(tree, "rev-parse", "HEAD")
            except (OSError, subprocess.SubprocessError):
                pass
    finally:
        if proc and proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
        if spec["permission"] == "read_only" and not spec.get("persistentTree") and tree.exists():
            subprocess.run(["git","-C",str(repo),"worktree","remove","--force",str(tree)], capture_output=True)
        emit(terminal)
        write_state(folder, status=terminal["type"], pgid=None)


def tail(folder, after):
    with (folder / "events.jsonl").open() as f:
        while True:
            cursor = f.tell()
            line = f.readline()
            if not line.endswith("\n"):
                f.seek(cursor)
                time.sleep(0.04)
                continue
            event = json.loads(line)
            if event["seq"] > after:
                print(line.rstrip(), flush=True)
            if event["type"] in ("completed", "failed"):
                return


def main(op, spec):
    os.umask(0o077)
    repo = Path(spec["repoPath"]).expanduser().resolve()
    if op == "http_proxy":
        port, target, method = spec["port"], spec["path"], spec["method"]
        if not 1024 <= port <= 65535 or port == 4321 or method not in ("GET", "HEAD"):
            raise ValueError("Invalid preview endpoint")
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
        try:
            connection.request(method, target, headers={"Accept-Encoding": "identity"})
            response = connection.getresponse()
            limit = 8 * 1024 * 1024
            body = response.read(limit + 1)
            if len(body) > limit:
                raise ValueError("Preview exceeds size limit")
            return dict(status=response.status, location=response.getheader("Location"),
                        mime=response.getheader("Content-Type", "application/octet-stream"),
                        body=base64.b64encode(body).decode("ascii"))
        finally:
            connection.close()
    if op == "probe":
        return probe(repo, spec["engines"])
    root = Path(os.environ.get("COVE_RUNNER_ROOT", "~/.cache/covestack")).expanduser() / identifier(spec["nodeId"])
    root.mkdir(parents=True, exist_ok=True)
    tree = root / ("wt-" + identifier(spec.get("treeId", spec.get("runId", "unused"))))
    folder = root / identifier(spec.get("runId", "unused"))
    if spec.get("localTreePath"):
        tree = Path(spec["localTreePath"])
    if op in ("diff_files", "diff_file", "export_patch"):
        return patch_data(tree, spec, op)
    if op == "import_patch":
        return import_patch(tree, spec)
    if op == "verify_base":
        return git(repo, "rev-parse", "--verify", "--end-of-options", spec["baseCommitSha"]+"^{commit}")
    if op == "prepare_worktree":
        return prepare(repo, tree, spec)
    if op == "diff":
        return diff(tree, spec)
    if op == "cleanup":
        git(repo, "worktree", "remove", "--force", str(tree))
        return dict(ok=True)
    if op == "cancel":
        folder.mkdir(exist_ok=True)
        (folder/"cancel").touch()
        deadline = time.monotonic()+0.45
        while not (folder/"state.json").exists() and time.monotonic()<deadline:
            time.sleep(.02)
        if (folder/"state.json").exists():
            pgid = json.loads((folder/"state.json").read_text()).get("pgid")
            if pgid:
                try:
                    os.killpg(pgid, signal.SIGTERM)
                    time.sleep(1)
                    os.killpg(pgid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        return dict(ok=True)
    if op == "status":
        return json.loads((folder/"state.json").read_text())
    if op == "run":
        folder.mkdir(exist_ok=True)
        try:
            (folder/"events.jsonl").touch(exist_ok=False)
        except FileExistsError:
            pass
        else:
            if os.fork() == 0:
                os.setsid()
                fd = os.open(os.devnull, os.O_RDWR)
                for stream in (0,1,2):
                    os.dup2(fd, stream)
                supervise(folder, repo, tree, spec)
                os._exit(0)
    if op in ("run", "attach"):
        tail(folder, spec.get("afterSeq", 0))
        return None
    raise ValueError("Unknown operation")


def serve(op, spec):
    value = main(op, spec)
    if value is not None:
        print(json.dumps(value), flush=True)


if __name__ == "__main__" and len(sys.argv)>1 and sys.argv[0] != "-":
    serve(sys.argv[1], json.load(sys.stdin))
