#!/usr/bin/env python3
"""Pull November Epics and Feats from Confluence, and push a Jira round trip.

Stdlib only. Jira token is read from a file or JIRA_TOKEN. Confluence token is
read from CONFLUENCE_PERSONAL_TOKEN or the local Cursor MCP config. Tokens are
never printed.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import re
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request
from html.parser import HTMLParser
from pathlib import Path

JIRA_BASE = os.environ.get("JIRA_BASE_URL", "https://jira.nutanix.com").rstrip("/")
CONFLUENCE_BASE = os.environ.get(
    "CONFLUENCE_URL", "https://confluence.eng.nutanix.com:8443"
).rstrip("/")
DEFAULT_PAGE = "611030273"
DEFAULT_TOKEN_FILE = Path("/home/rakeshkumar.r/jira_sheets_key")
DEFAULT_OUT = Path("sheets/november_2026.csv")
MCP_JSON = Path.home() / ".cursor" / "mcp.json"
PROP_KEY = "jira-sheets"
KEY_RE = re.compile(r"\b((?:ENG|FEAT)-\d+)\b")


def load_jira_token(path: Path | None) -> str:
    env = (os.environ.get("JIRA_TOKEN") or os.environ.get("JIRA_PERSONAL_TOKEN") or "").strip()
    if env:
        return env
    token_path = path or DEFAULT_TOKEN_FILE
    if not token_path.is_file():
        raise SystemExit(f"Jira token file not found: {token_path}")
    token = token_path.read_text().strip()
    if not token:
        raise SystemExit(f"Jira token file is empty: {token_path}")
    return token


def load_confluence_token() -> str:
    env = (os.environ.get("CONFLUENCE_PERSONAL_TOKEN") or "").strip()
    if env:
        return env
    if not MCP_JSON.is_file():
        raise SystemExit(
            "No Confluence token. Set CONFLUENCE_PERSONAL_TOKEN or add "
            "X-Atlassian-Confluence-Personal-Token to ~/.cursor/mcp.json."
        )
    data = json.loads(MCP_JSON.read_text())
    headers = (
        data.get("mcpServers", {})
        .get("atlassian", {})
        .get("headers", {})
    )
    token = (headers.get("X-Atlassian-Confluence-Personal-Token") or "").strip()
    if not token:
        raise SystemExit("Confluence personal token is missing from ~/.cursor/mcp.json")
    return token


def _ssl_context():
    ctx = ssl.create_default_context()
    try:
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    except Exception:
        pass
    return ctx


def http(token: str, method: str, url: str, payload=None):
    body = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(
        url,
        data=body,
        method=method,
        headers={
            "Authorization": "Bearer " + token,
            "Accept": "application/json",
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, context=_ssl_context(), timeout=60) as resp:
            raw = resp.read()
            parsed = json.loads(raw.decode()) if raw else {}
            return resp.status, parsed
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = {"message": raw[:300]}
        return exc.code, parsed


class _Rows(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.rows = []
        self._row = None
        self._cell = None
        self._skip_tables = 0

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "table":
            if self._row is not None or self._cell is not None:
                self._skip_tables += 1
            return
        if self._skip_tables:
            return
        if tag == "tr":
            self._row = []
        elif tag in ("td", "th") and self._row is not None:
            self._cell = {"text": "", "strong": False, "keys": []}
        elif tag == "strong" and self._cell is not None:
            self._cell["strong"] = True
        elif tag == "a" and self._cell is not None:
            match = KEY_RE.search(attrs.get("href", ""))
            if match:
                self._cell["keys"].append(match.group(1))
        elif tag == "br" and self._cell is not None:
            self._cell["text"] += " "

    def handle_endtag(self, tag):
        if tag == "table" and self._skip_tables:
            self._skip_tables -= 1
            return
        if self._skip_tables:
            return
        if tag in ("td", "th") and self._cell is not None and self._row is not None:
            self._cell["text"] = re.sub(r"\s+", " ", self._cell["text"]).strip()
            self._row.append(self._cell)
            self._cell = None
        elif tag == "tr" and self._row is not None:
            if any(cell["text"] or cell["keys"] for cell in self._row):
                self.rows.append(self._row)
            self._row = None

    def handle_data(self, data):
        if self._cell is not None and not self._skip_tables:
            self._cell["text"] += data


def epic_section(html: str) -> str:
    marker = "Epics covered in November"
    if marker not in html:
        raise SystemExit("Confluence page has no 'Epics covered in November' section")
    return html.split(marker, 1)[1].split("<h2>", 1)[0]


def parse_plan(html: str) -> list[dict]:
    parser = _Rows()
    parser.feed(epic_section(html))
    current = None
    epics = []
    feats = {}
    order = []
    for row in parser.rows:
        first = row[0]
        title = first["text"]
        low = title.lower()
        if low == "feature":
            continue
        keys = list(dict.fromkeys(first["keys"] or KEY_RE.findall(title)))
        feat_keys = [key for key in keys if key.startswith("FEAT-")]
        eng_keys = [key for key in keys if key.startswith("ENG-")]
        owner = row[1]["text"] if len(row) > 1 else ""
        scope = row[2]["text"] if len(row) > 2 else ""
        if feat_keys:
            epic = current
            named = re.search(r"Epic\s+(ENG-\d+)", scope)
            if named:
                epic = named.group(1)
            key = feat_keys[0]
            if key in feats:
                extra = scope.strip()
                if extra and extra not in feats[key]["november_scope"]:
                    feats[key]["november_scope"] = (
                        feats[key]["november_scope"] + " | " + extra
                    ).strip(" |")
                continue
            feats[key] = {
                "key": key,
                "kind": "Feature",
                "epic": epic or "",
                "plan_name": title,
                "owner": owner,
                "november_scope": scope,
            }
            order.append(key)
            continue
        if "tech debt" in low or low.startswith("component coverage"):
            continue
        if eng_keys and not owner:
            current = eng_keys[0]
            epics.append(
                {
                    "key": current,
                    "kind": "Epic",
                    "epic": "",
                    "plan_name": title,
                    "owner": "",
                    "november_scope": "",
                }
            )
    return epics + [feats[key] for key in order]


def fetch_page(token: str, page_id: str) -> tuple[str, str]:
    url = (
        f"{CONFLUENCE_BASE}/rest/api/content/{page_id}"
        "?expand=body.storage,version"
    )
    status, data = http(token, "GET", url)
    if status != 200:
        raise SystemExit(f"Confluence page {page_id} failed: HTTP {status}")
    title = data.get("title") or page_id
    html = ((data.get("body") or {}).get("storage") or {}).get("value") or ""
    if not html:
        raise SystemExit(f"Confluence page {page_id} returned an empty body")
    return title, html


def fetch_issues(token: str, keys: list[str]) -> dict[str, dict]:
    found = {}
    for start in range(0, len(keys), 40):
        chunk = keys[start : start + 40]
        jql = "key in (" + ",".join(chunk) + ")"
        query = urllib.parse.urlencode(
            {
                "jql": jql,
                "maxResults": 50,
                "fields": "summary,status,assignee,issuetype",
            }
        )
        status, data = http(token, "GET", f"{JIRA_BASE}/rest/api/2/search?{query}")
        if status != 200:
            raise SystemExit(f"Jira search failed: HTTP {status}")
        for issue in data.get("issues") or []:
            fields = issue.get("fields") or {}
            assignee = fields.get("assignee") or {}
            found[issue["key"]] = {
                "jira_summary": fields.get("summary") or "",
                "status": (fields.get("status") or {}).get("name") or "",
                "assignee": assignee.get("displayName") or assignee.get("name") or "",
                "issue_type": (fields.get("issuetype") or {}).get("name") or "",
            }
    return found


def write_sheet(rows: list[dict], path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fieldnames = [
        "key",
        "kind",
        "epic",
        "plan_name",
        "owner",
        "november_scope",
        "status",
        "assignee",
        "jira_summary",
        "issue_type",
        "url",
    ]
    with path.open("w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)
    path.with_suffix(".json").write_text(json.dumps(rows, indent=2) + "\n")


def cmd_pull(args) -> int:
    page_title, html = fetch_page(load_confluence_token(), args.page)
    planned = parse_plan(html)
    if not planned:
        raise SystemExit("No Epics or Feats parsed from the November plan")
    live = fetch_issues(load_jira_token(args.token_file), [row["key"] for row in planned])
    missing = [row["key"] for row in planned if row["key"] not in live]
    rows = []
    for row in planned:
        item = dict(row)
        item.update(live.get(row["key"], {}))
        item["url"] = f"{JIRA_BASE}/browse/{row['key']}"
        rows.append(item)
    out = Path(args.out)
    write_sheet(rows, out)
    epics = sum(1 for row in rows if row["kind"] == "Epic")
    feats = sum(1 for row in rows if row["kind"] == "Feature")
    print(f"page {page_title}")
    print(f"pulled {epics} epics and {feats} feats -> {out}")
    if missing:
        print("missing in Jira: " + ", ".join(missing))
        return 1
    return 0


def property_url(key: str) -> str:
    return f"{JIRA_BASE}/rest/api/2/issue/{urllib.parse.quote(key)}/properties/{PROP_KEY}"


def cmd_push(args) -> int:
    sheet = Path(args.sheet)
    if not sheet.is_file():
        raise SystemExit(f"Sheet not found: {sheet}. Run pull first.")
    rows = json.loads(sheet.with_suffix(".json").read_text())
    if args.key:
        rows = [row for row in rows if row["key"] == args.key]
        if not rows:
            raise SystemExit(f"{args.key} is not in {sheet}")
    token = load_jira_token(args.token_file)
    if not args.apply and not args.clear:
        print(f"would push {len(rows)} issue properties (pass --apply)")
        for row in rows:
            print(f"  {row['key']} {row['kind']}")
        return 0
    for row in rows:
        url = property_url(row["key"])
        if args.clear:
            status, _data = http(token, "DELETE", url)
            if status not in (200, 204, 404):
                raise SystemExit(f"clear {row['key']} failed: HTTP {status}")
            print(f"cleared {row['key']}")
            continue
        payload = {
            "source": f"confluence:{args.page}",
            "kind": row["kind"],
            "epic": row.get("epic") or "",
            "owner": row.get("owner") or "",
            "november_scope": row.get("november_scope") or "",
            "status": row.get("status") or "",
        }
        status, data = http(token, "PUT", url, payload)
        if status not in (200, 201):
            raise SystemExit(f"push {row['key']} failed: HTTP {status} {data}")
        check, stored = http(token, "GET", url)
        if check != 200 or (stored.get("value") or stored).get("kind") != row["kind"]:
            # Jira property GET is {"key": "...", "value": {...}}
            value = stored.get("value") if isinstance(stored, dict) else None
            if not isinstance(value, dict) or value.get("kind") != row["kind"]:
                raise SystemExit(f"push verify failed for {row['key']}: HTTP {check}")
        print(f"pushed {row['key']}")
    return 0


def cmd_roundtrip(args) -> int:
    token = load_jira_token(args.token_file)
    url = property_url(args.key)
    payload = {"source": "jira-sheets-roundtrip", "ok": True, "key": args.key}
    status, data = http(token, "PUT", url, payload)
    if status not in (200, 201):
        raise SystemExit(f"jira push failed: HTTP {status} {data}")
    status, stored = http(token, "GET", url)
    value = stored.get("value") if isinstance(stored, dict) else None
    if status != 200 or not isinstance(value, dict) or value.get("ok") is not True:
        raise SystemExit(f"jira pull of pushed property failed: HTTP {status}")
    status, _data = http(token, "DELETE", url)
    if status not in (200, 204):
        raise SystemExit(f"cleanup of {args.key} property failed: HTTP {status}")
    status, _data = http(token, "GET", url)
    if status != 404:
        raise SystemExit(f"property still present on {args.key}: HTTP {status}")
    print(f"jira push and jira pull ok for {args.key}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Jira sheets for the November plan")
    parser.add_argument("--token-file", type=Path, default=None)
    sub = parser.add_subparsers(dest="cmd", required=True)

    pull = sub.add_parser("pull", help="Pull November Epics and Feats into a sheet")
    pull.add_argument("--page", default=DEFAULT_PAGE)
    pull.add_argument("--out", default=str(DEFAULT_OUT))
    pull.set_defaults(func=cmd_pull)

    push = sub.add_parser("push", help="Push sheet rows onto a hidden Jira property")
    push.add_argument("--sheet", default=str(DEFAULT_OUT))
    push.add_argument("--page", default=DEFAULT_PAGE)
    push.add_argument("--key", default="")
    push.add_argument("--apply", action="store_true")
    push.add_argument("--clear", action="store_true")
    push.set_defaults(func=cmd_push)

    trip = sub.add_parser("roundtrip", help="Push a Jira property, read it, then remove it")
    trip.add_argument("--key", default="FEAT-20512")
    trip.set_defaults(func=cmd_roundtrip)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
