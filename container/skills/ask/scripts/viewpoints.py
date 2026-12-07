#!/usr/bin/env python3
"""Maintain a small source-anchored viewpoint store for the `ask` skill.

This mirrors the wordbank's layout at the panel boundary:
derived JSON/Markdown files are rebuilt after each add so the `观点` web panel
can read compact, stable snapshots. The source of truth is SQLite, not JSONL,
because viewpoints are mutable: the reader may answer one question now, then
supplement that answer or answer the other two questions later.

The one schema difference from the wordbank is intentional: the anchor field is
`viewpoint` (the reader's own answer), recorded alongside the `question` that
prompted it. There is deliberately NO score / verdict / correction field — `ask`
is a scribe, not a grader.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sqlite3
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DB_FILENAME = "viewpoints.db"


def utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def slugify_topic(topic: str) -> str:
    raw = topic.strip().lower()
    ascii_slug = re.sub(r"[^a-z0-9]+", "-", raw).strip("-")
    ascii_slug = re.sub(r"-{2,}", "-", ascii_slug)
    if ascii_slug:
        return ascii_slug[:80]
    digest = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:10]
    return f"topic-{digest}"


def load_json(path: Path) -> Any:
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def normalize_question_key(question: str) -> str:
    return re.sub(r"\s+", " ", question).strip().lower()


def source_key(source: dict[str, Any]) -> str:
    url = str(source.get("url") or "").strip().lower()
    if url:
        return f"url:{url}"
    parts = [
        str(source.get("title") or "").strip().lower(),
        str(source.get("author") or "").strip().lower(),
        str(source.get("publication") or "").strip().lower(),
        str(source.get("date") or "").strip().lower(),
    ]
    return "source:" + "|".join(parts)


def normalize_entry(raw: dict[str, Any], now: str) -> dict[str, Any]:
    source = raw.get("source") if isinstance(raw.get("source"), dict) else {}
    topic = str(raw.get("topic") or "uncategorized").strip() or "uncategorized"
    language = str(raw.get("language") or "unknown").strip().lower() or "unknown"
    viewpoint = str(raw.get("viewpoint") or raw.get("answer") or "").strip()
    question = str(raw.get("question") or "").strip()
    quote = str(raw.get("quote") or "").strip()
    if not viewpoint:
        raise ValueError("entry missing viewpoint")
    topic_slug = slugify_topic(topic)
    normalized_source = {
        "title": str(source.get("title") or "unknown source").strip(),
        "author": str(source.get("author") or "").strip(),
        "publication": str(source.get("publication") or "").strip(),
        "url": str(source.get("url") or "").strip(),
        "location": str(source.get("location") or "").strip(),
        "date": str(source.get("date") or "").strip(),
    }
    question_key = normalize_question_key(question)
    logical_key = f"{topic_slug}\n{question_key}\n{source_key(normalized_source)}"

    normalized = {
        "id": raw.get("id")
        or hashlib.sha1((logical_key if question_key else f"{viewpoint}\n{question}\n{now}").encode("utf-8")).hexdigest()[
            :16
        ],
        "created_at": raw.get("created_at") or now,
        "updated_at": raw.get("updated_at") or raw.get("created_at") or now,
        "question": question,
        "question_key": question_key,
        "viewpoint": viewpoint,
        "language": language,
        "topic": topic,
        "topic_slug": topic_slug,
        "source_key": source_key(normalized_source),
        "source": normalized_source,
        "quote": quote,
        "tags": [str(t).strip() for t in raw.get("tags", []) if str(t).strip()]
        if isinstance(raw.get("tags", []), list)
        else [],
    }
    return normalized


def read_legacy_jsonl(root: Path) -> list[dict[str, Any]]:
    entries_path = root / "entries.jsonl"
    if not entries_path.exists():
        return []

    out: list[dict[str, Any]] = []
    with entries_path.open("r", encoding="utf-8") as f:
        for line_no, line in enumerate(f, start=1):
            if not line.strip():
                continue
            try:
                value = json.loads(line)
            except json.JSONDecodeError as exc:
                raise ValueError(f"invalid JSONL at line {line_no}: {exc}") from exc
            if isinstance(value, dict):
                out.append(value)
    return out


def write_json(path: Path, value: Any) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def entry_time(entry: dict[str, Any]) -> str:
    return str(entry.get("updated_at") or entry.get("created_at") or "")


def append_unique(existing: str, incoming: str) -> str:
    existing = existing.strip()
    incoming = incoming.strip()
    if not incoming:
        return existing
    if not existing:
        return incoming
    if incoming == existing or incoming in existing:
        return existing
    return f"{existing}\n\n{incoming}"


def open_db(root: Path) -> sqlite3.Connection:
    root.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(root / DB_FILENAME)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA journal_mode=DELETE")
    db.execute("PRAGMA foreign_keys=ON")
    ensure_schema(db)
    migrate_legacy_jsonl_if_needed(root, db)
    return db


def ensure_schema(db: sqlite3.Connection) -> None:
    db.executescript(
        """
        CREATE TABLE IF NOT EXISTS viewpoints (
          id TEXT PRIMARY KEY,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          question TEXT NOT NULL DEFAULT '',
          question_key TEXT NOT NULL DEFAULT '',
          viewpoint TEXT NOT NULL,
          language TEXT NOT NULL DEFAULT 'unknown',
          topic TEXT NOT NULL DEFAULT 'uncategorized',
          topic_slug TEXT NOT NULL DEFAULT 'uncategorized',
          source_key TEXT NOT NULL DEFAULT '',
          source_title TEXT NOT NULL DEFAULT 'unknown source',
          source_author TEXT NOT NULL DEFAULT '',
          source_publication TEXT NOT NULL DEFAULT '',
          source_url TEXT NOT NULL DEFAULT '',
          source_location TEXT NOT NULL DEFAULT '',
          source_date TEXT NOT NULL DEFAULT '',
          quote TEXT NOT NULL DEFAULT '',
          tags_json TEXT NOT NULL DEFAULT '[]'
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_viewpoints_logical_question
          ON viewpoints(topic_slug, question_key, source_key)
          WHERE question_key <> '';
        """
    )


def db_count(db: sqlite3.Connection) -> int:
    return int(db.execute("SELECT COUNT(*) AS count FROM viewpoints").fetchone()["count"])


def row_to_entry(row: sqlite3.Row) -> dict[str, Any]:
    try:
        tags = json.loads(str(row["tags_json"] or "[]"))
    except json.JSONDecodeError:
        tags = []
    if not isinstance(tags, list):
        tags = []
    return {
        "id": row["id"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "question": row["question"],
        "viewpoint": row["viewpoint"],
        "language": row["language"],
        "topic": row["topic"],
        "topic_slug": row["topic_slug"],
        "source": {
            "title": row["source_title"],
            "author": row["source_author"],
            "publication": row["source_publication"],
            "url": row["source_url"],
            "location": row["source_location"],
            "date": row["source_date"],
        },
        "quote": row["quote"],
        "tags": [str(t).strip() for t in tags if str(t).strip()],
    }


def merge_source(existing: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
    merged = dict(existing)
    for key in ["title", "author", "publication", "url", "location", "date"]:
        old = str(merged.get(key) or "").strip()
        new = str(incoming.get(key) or "").strip()
        if not old or old == "unknown source":
            merged[key] = new or old
    return merged


def merge_entry(existing: dict[str, Any], incoming: dict[str, Any], now: str) -> dict[str, Any]:
    merged = dict(existing)
    merged["viewpoint"] = append_unique(str(existing.get("viewpoint") or ""), str(incoming.get("viewpoint") or ""))
    merged["quote"] = append_unique(str(existing.get("quote") or ""), str(incoming.get("quote") or ""))
    merged["updated_at"] = now

    if not str(merged.get("question") or "").strip():
        merged["question"] = incoming.get("question") or ""
    if str(merged.get("language") or "unknown") == "unknown" and incoming.get("language"):
        merged["language"] = incoming["language"]
    if str(merged.get("topic") or "uncategorized") == "uncategorized" and incoming.get("topic"):
        merged["topic"] = incoming["topic"]
        merged["topic_slug"] = incoming.get("topic_slug") or slugify_topic(str(incoming.get("topic") or "uncategorized"))

    existing_source = merged.get("source") if isinstance(merged.get("source"), dict) else {}
    incoming_source = incoming.get("source") if isinstance(incoming.get("source"), dict) else {}
    merged["source"] = merge_source(existing_source, incoming_source)

    tags = []
    for tag in list(existing.get("tags") if isinstance(existing.get("tags"), list) else []) + list(
        incoming.get("tags") if isinstance(incoming.get("tags"), list) else []
    ):
        tag_text = str(tag).strip()
        if tag_text and tag_text not in tags:
            tags.append(tag_text)
    merged["tags"] = tags
    return merged


def find_existing(db: sqlite3.Connection, entry: dict[str, Any]) -> sqlite3.Row | None:
    row = db.execute("SELECT * FROM viewpoints WHERE id = ?", (entry["id"],)).fetchone()
    if row is not None:
        return row
    if entry.get("question_key"):
        return db.execute(
            """
            SELECT * FROM viewpoints
            WHERE topic_slug = ? AND question_key = ? AND source_key = ?
            """,
            (entry["topic_slug"], entry["question_key"], entry["source_key"]),
        ).fetchone()
    return None


def write_entry(db: sqlite3.Connection, entry: dict[str, Any]) -> None:
    source = entry.get("source") if isinstance(entry.get("source"), dict) else {}
    db.execute(
        """
        INSERT INTO viewpoints (
          id, created_at, updated_at, question, question_key, viewpoint, language,
          topic, topic_slug, source_key, source_title, source_author,
          source_publication, source_url, source_location, source_date, quote, tags_json
        )
        VALUES (
          :id, :created_at, :updated_at, :question, :question_key, :viewpoint, :language,
          :topic, :topic_slug, :source_key, :source_title, :source_author,
          :source_publication, :source_url, :source_location, :source_date, :quote, :tags_json
        )
        ON CONFLICT(id) DO UPDATE SET
          updated_at = excluded.updated_at,
          question = excluded.question,
          question_key = excluded.question_key,
          viewpoint = excluded.viewpoint,
          language = excluded.language,
          topic = excluded.topic,
          topic_slug = excluded.topic_slug,
          source_key = excluded.source_key,
          source_title = excluded.source_title,
          source_author = excluded.source_author,
          source_publication = excluded.source_publication,
          source_url = excluded.source_url,
          source_location = excluded.source_location,
          source_date = excluded.source_date,
          quote = excluded.quote,
          tags_json = excluded.tags_json
        """,
        {
            "id": entry["id"],
            "created_at": entry["created_at"],
            "updated_at": entry["updated_at"],
            "question": entry.get("question") or "",
            "question_key": entry.get("question_key") or normalize_question_key(str(entry.get("question") or "")),
            "viewpoint": entry["viewpoint"],
            "language": entry.get("language") or "unknown",
            "topic": entry.get("topic") or "uncategorized",
            "topic_slug": entry.get("topic_slug") or slugify_topic(str(entry.get("topic") or "uncategorized")),
            "source_key": entry.get("source_key") or source_key(source),
            "source_title": source.get("title") or "unknown source",
            "source_author": source.get("author") or "",
            "source_publication": source.get("publication") or "",
            "source_url": source.get("url") or "",
            "source_location": source.get("location") or "",
            "source_date": source.get("date") or "",
            "quote": entry.get("quote") or "",
            "tags_json": json.dumps(entry.get("tags") if isinstance(entry.get("tags"), list) else [], ensure_ascii=False),
        },
    )


def add_entry(db: sqlite3.Connection, entry: dict[str, Any], now: str) -> str:
    existing = find_existing(db, entry)
    if existing is None:
        write_entry(db, entry)
        return "added"
    merged = merge_entry(row_to_entry(existing), entry, now)
    merged["id"] = existing["id"]
    merged["created_at"] = existing["created_at"]
    merged["question_key"] = normalize_question_key(str(merged.get("question") or ""))
    merged["source_key"] = source_key(merged.get("source") if isinstance(merged.get("source"), dict) else {})
    write_entry(db, merged)
    return "updated"


def migrate_legacy_jsonl_if_needed(root: Path, db: sqlite3.Connection) -> None:
    if db_count(db) > 0:
        return
    legacy_entries = read_legacy_jsonl(root)
    if not legacy_entries:
        return
    now = utc_now()
    for raw in legacy_entries:
        if not isinstance(raw, dict):
            continue
        normalized = normalize_entry(raw, now)
        add_entry(db, normalized, now)
    db.commit()


def read_entries(root: Path) -> list[dict[str, Any]]:
    db = open_db(root)
    try:
        rows = db.execute("SELECT * FROM viewpoints ORDER BY updated_at DESC, created_at DESC").fetchall()
        return [row_to_entry(row) for row in rows]
    finally:
        db.close()


def rebuild(root: Path) -> dict[str, Any]:
    entries = read_entries(root)
    by_topic: dict[str, list[dict[str, Any]]] = defaultdict(list)
    language_counts: Counter[str] = Counter()
    source_counts: Counter[str] = Counter()

    for entry in entries:
        slug = str(entry.get("topic_slug") or slugify_topic(str(entry.get("topic") or "uncategorized")))
        by_topic[slug].append(entry)
        language_counts[str(entry.get("language") or "unknown")] += 1
        source = entry.get("source") if isinstance(entry.get("source"), dict) else {}
        source_counts[str(source.get("title") or "unknown source")] += 1

    topics = []
    by_topic_dir = root / "by-topic"
    if by_topic_dir.exists():
        shutil.rmtree(by_topic_dir)
    by_topic_dir.mkdir(parents=True, exist_ok=True)

    for slug, topic_entries in sorted(by_topic.items()):
        display_topic = str(topic_entries[0].get("topic") or slug)
        topics.append(
            {
                "slug": slug,
                "topic": display_topic,
                "count": len(topic_entries),
                "languages": dict(Counter(str(e.get("language") or "unknown") for e in topic_entries)),
                "latest_at": max(entry_time(e) for e in topic_entries),
            }
        )
        write_topic_markdown(by_topic_dir / f"{slug}.md", display_topic, topic_entries)

    recent = sorted(entries, key=entry_time, reverse=True)[:50]
    index = {
        "updated_at": utc_now(),
        "total_entries": len(entries),
        "topics": sorted(topics, key=lambda t: (-int(t["count"]), str(t["topic"]))),
        "languages": dict(sorted(language_counts.items())),
        "sources": [{"title": title, "count": count} for title, count in source_counts.most_common()],
    }
    write_json(root / "index.json", index)
    write_json(root / "recent.json", recent)
    return index


def write_topic_markdown(path: Path, topic: str, entries: list[dict[str, Any]]) -> None:
    lines = [f"# {topic}", ""]
    for entry in sorted(entries, key=entry_time, reverse=True):
        source = entry.get("source") if isinstance(entry.get("source"), dict) else {}
        title = source.get("title") or "unknown source"
        location = source.get("location") or ""
        question = str(entry.get("question") or "").strip()
        quote = str(entry.get("quote") or "").strip()
        quote_block = ["> " + quote.replace("\n", "\n> "), ""] if quote else []
        lines.extend(
            [
                f"## {question or 'Viewpoint'}",
                "",
                f"- Language: {entry.get('language', 'unknown')}",
                f"- Created: {entry.get('created_at', '')}",
                f"- Source: {title}{(' · ' + location) if location else ''}",
                "",
                *quote_block,
                str(entry.get("viewpoint", "")).strip(),
                "",
            ]
        )
    path.write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")


def cmd_add(args: argparse.Namespace) -> None:
    root = Path(args.root)
    payload = load_json(Path(args.input))
    raw_entries = payload if isinstance(payload, list) else [payload]
    if not all(isinstance(item, dict) for item in raw_entries):
        raise SystemExit("input must be a JSON object or array of objects")

    now = utc_now()
    normalized = [normalize_entry(item, now) for item in raw_entries]
    added = 0
    updated = 0
    db = open_db(root)
    try:
        for entry in normalized:
            result = add_entry(db, entry, now)
            if result == "added":
                added += 1
            else:
                updated += 1
        db.commit()
    finally:
        db.close()
    index = rebuild(root)
    print(
        json.dumps(
            {"saved": len(normalized), "added": added, "updated": updated, "total_entries": index["total_entries"]},
            ensure_ascii=False,
        )
    )


def cmd_reindex(args: argparse.Namespace) -> None:
    root = Path(args.root)
    db = open_db(root)
    db.close()
    index = rebuild(root)
    print(json.dumps({"reindexed": True, "total_entries": index["total_entries"]}, ensure_ascii=False))


def cmd_recent(args: argparse.Namespace) -> None:
    root = Path(args.root)
    entries = read_entries(root)
    recent = sorted(entries, key=entry_time, reverse=True)[: args.limit]
    print(json.dumps(recent, ensure_ascii=False, indent=2))


def main() -> None:
    parser = argparse.ArgumentParser(description="Maintain the language viewpoint store")
    sub = parser.add_subparsers(dest="command", required=True)

    add = sub.add_parser("add", help="upsert entries from a JSON object/array")
    add.add_argument("--root", required=True)
    add.add_argument("--input", required=True)
    add.set_defaults(func=cmd_add)

    reindex = sub.add_parser("reindex", help="rebuild derived files from viewpoints.db")
    reindex.add_argument("--root", required=True)
    reindex.set_defaults(func=cmd_reindex)

    recent = sub.add_parser("recent", help="print recent entries")
    recent.add_argument("--root", required=True)
    recent.add_argument("--limit", type=int, default=20)
    recent.set_defaults(func=cmd_recent)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
