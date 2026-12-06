import json
import sqlite3
import uuid
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXPORT = ROOT / "migration" / "production-export.sql"
MIGRATIONS = [
    ROOT / "migrations" / "0001_initial_schema.sql",
    ROOT / "migrations" / "0002_article_attachments_flexible.sql",
    ROOT / "migrations" / "0003_performance_progression.sql",
]
OUT_DIR = ROOT / "v2-import"
OUT_SQL = OUT_DIR / "import.sql"
OUT_REPORT = OUT_DIR / "import-report.json"
NAMESPACE = uuid.UUID("6a81c3f0-39a7-4a9d-bd77-2d6eaf4f9d12")

report = {
    "status": "RUNNING",
    "source": {},
    "target": {},
    "checks": [],
    "warnings": [],
    "excluded": {
        "article_reactions": "Intentionally excluded from v2",
        "site_visits": "Intentionally excluded from v2",
    },
}


def sid(kind, value):
    return str(uuid.uuid5(NAMESPACE, f"{kind}:{value}"))


def text(value):
    return "" if value is None else str(value)


def norm(value):
    return " ".join(text(value).casefold().split())


def parsed(value, fallback=None):
    if value is None or value == "":
        return fallback
    if isinstance(value, (dict, list)):
        return value
    try:
        return json.loads(value)
    except (TypeError, json.JSONDecodeError):
        return fallback


def boolean(value, default=False):
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        return value.strip().casefold() in {"1", "true", "yes", "да"}
    return default


def unique_strings(values):
    result, seen = [], set()
    for value in values or []:
        value = text(value).strip()
        key = norm(value)
        if value and key not in seen:
            seen.add(key)
            result.append(value)
    return result


def insert(db, table, values):
    info = db.execute(f'PRAGMA table_info("{table}")').fetchall()
    if not info:
        raise RuntimeError(f"Target table missing: {table}")
    columns = {row[1] for row in info}
    data = {key: value for key, value in values.items() if key in columns}
    for col in info:
        name, declared, notnull, default, pk = col[1], (col[2] or "").upper(), bool(col[3]), col[4], bool(col[5])
        if not notnull or default is not None or (pk and declared == "INTEGER"):
            continue
        if name not in data or data[name] is None:
            raise RuntimeError(f"Required target value missing: {table}.{name}; values={data!r}")
    names = list(data)
    sql = (
        f'INSERT INTO "{table}" ({", ".join(chr(34)+n+chr(34) for n in names)}) '
        f'VALUES ({", ".join("?" for _ in names)})'
    )
    try:
        db.execute(sql, [data[name] for name in names])
    except sqlite3.IntegrityError as exc:
        raise RuntimeError(f"Insert failed: {table}; values={data!r}; error={exc}") from exc


def source_count(db, table):
    return db.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]


def load_source():
    if not EXPORT.exists():
        raise FileNotFoundError(f"Production export not found: {EXPORT}")
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript(EXPORT.read_text(encoding="utf-8-sig"))
    db.execute("PRAGMA foreign_keys=ON")
    return db


def load_target():
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    for path in MIGRATIONS:
        if not path.exists():
            raise FileNotFoundError(f"Migration file not found: {path}")
        db.executescript(path.read_text(encoding="utf-8-sig"))
    db.execute("PRAGMA foreign_keys=ON")
    return db


def app_state(source):
    result = {}
    for row in source.execute("SELECT key, value FROM app_state"):
        result[row["key"]] = parsed(row["value"])
    return result


def season_key(value):
    value = text(value).strip()
    return "0" if norm(value) in {"битва сезонов", "battle of seasons"} else value


def season_title(number):
    return "Битва сезонов" if number == 0 else f"Сезон {number}"


def episode_type(title):
    value = norm(title)
    if value == "финал":
        return "final"
    if "полуфинал" in value:
        return "semifinal"
    if "четвертьфинал" in value:
        return "quarterfinal"
    return "regular" if value.isdigit() else "special"


def episode_number(title):
    value = text(title).strip()
    return int(value) if value.isdigit() else None


def change_category(change):
    value = text(change).strip().casefold()
    if value.startswith(("[добавлено]", "[добавлен]", "[added]")):
        return "added"
    if value.startswith(("[исправлено]", "[исправлен]", "[fixed]")):
        return "fixed"
    if value.startswith(("[изменено]", "[изменён]", "[изменен]", "[changed]")):
        return "changed"
    report["warnings"].append(
        f"Version change category not explicit; preserved as changed: {text(change)}"
    )
    return "changed"


def migrate(source, target):
    state = app_state(source)
    participants = state.get("participants") or []
    events = state.get("events") or []
    experts = state.get("experts") or []
    tags_source = state.get("expert_tags") or []
    site_polls = state.get("site_polls") or []
    versions = state.get("site_versions") or []

    source_tables = {
        row["name"]: source_count(source, row["name"])
        for row in source.execute(
            "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
        )
    }
    report["source"] = {
        "tables": source_tables,
        "app_state_keys": sorted(state),
        "performances": len(participants),
        "events": len(events),
        "experts": len(experts),
    }

    # Seasons and episodes
    seasons, episodes = {}, {}
    for item in participants:
        number = season_key(item.get("season"))
        title = text(item.get("episode")).strip()
        if not number or not title:
            raise RuntimeError(f"Performance missing season or episode: {item.get('id')}")
        seasons[number] = True
        episodes[(number, title)] = True

    season_ids = {}
    for number in sorted(seasons, key=lambda x: int(x) if x.isdigit() else 999):
        numeric = int(number) if number.isdigit() else 0
        season_id = sid("season", number)
        season_ids[numeric] = season_id
        insert(target, "seasons", {
            "id": season_id, "number": numeric, "title": season_title(numeric),
            "description": "", "sort_order": numeric if numeric else 9,
        })

    episode_ids, episode_order = {}, defaultdict(int)
    for number, title in sorted(
        episodes,
        key=lambda x: (int(x[0]) if x[0].isdigit() else 999, episode_number(x[1]) or 999, x[1]),
    ):
        episode_order[number] += 1
        episode_id = sid("episode", f"{number}:{title}")
        insert(target, "episodes", {
            "id": episode_id,
            "season_id": season_ids[int(number) if number.isdigit() else 0],
            "title": title,
            "episode_type": episode_type(title),
            "episode_number": episode_number(title),
            "air_date": None,
            "sort_order": episode_order[number],
        })
        episode_ids[(number, title)] = episode_id

    # Contestants and their facts/records
    contestants = {}
    for item in participants:
        first, last = text(item.get("firstName")).strip(), text(item.get("lastName")).strip()
        display = " ".join(x for x in (first, last) if x).strip()
        if not display:
            raise RuntimeError(f"Performance has no participant name: {item.get('id')}")
        key = norm(display)
        if key not in contestants:
            contestants[key] = {
                "id": sid("contestant", key), "first": first, "last": last,
                "display": display, "photo": item.get("primaryPhoto") or item.get("photo"),
                "facts": [], "records": [],
            }
        c = contestants[key]
        if not c["photo"]:
            c["photo"] = item.get("primaryPhoto") or item.get("photo")
        c["facts"].extend(item.get("facts") or [])
        c["records"].extend(item.get("records") or [])

    contestant_ids = {}
    for key, c in contestants.items():
        contestant_ids[key] = c["id"]
        insert(target, "contestants", {
            "id": c["id"], "first_name": c["first"], "last_name": c["last"],
            "display_name": c["display"], "photo_url": c["photo"] or None,
            "bio": "", "identity_verified": 1,
        })
        for i, fact in enumerate(unique_strings(c["facts"])):
            insert(target, "contestant_facts", {
                "id": sid("fact", f"{c['id']}:{i}:{fact}"),
                "contestant_id": c["id"], "fact": fact, "sort_order": i,
            })
        for i, record in enumerate(unique_strings(c["records"])):
            insert(target, "contestant_records", {
                "id": sid("record", f"{c['id']}:{i}:{record}"),
                "contestant_id": c["id"], "record": record, "sort_order": i,
            })

    # Performances and photos
    performance_ids = set()
    for index, item in enumerate(participants):
        legacy_id = text(item.get("id")).strip()
        if not legacy_id or legacy_id in performance_ids:
            raise RuntimeError(f"Missing or duplicate performance ID: {legacy_id!r}")
        performance_ids.add(legacy_id)
        display_key = norm(" ".join(x for x in (
            text(item.get("firstName")).strip(), text(item.get("lastName")).strip()
        ) if x))
        number, title = season_key(item.get("season")), text(item.get("episode")).strip()
        score = int(item.get("score") or 0)
        if not 0 <= score <= 100:
            raise RuntimeError(f"Score outside 0..100 for performance {legacy_id}: {score}")
        insert(target, "performances", {
            "id": legacy_id, "legacy_id": legacy_id,
            "contestant_id": contestant_ids[display_key],
            "season_id": season_ids[int(number) if number.isdigit() else 0],
            "episode_id": episode_ids[(number, title)],
            "song": text(item.get("song")), "score": score,
            "comment": text(item.get("comment")),
            "video_url": item.get("videoUrl") or None,
            "is_hidden": int(boolean(item.get("hidden"))),
            "is_battle": int(boolean(item.get("battle"))),
            "sort_order": index,
            "passed_next_stage": (
                None if item.get("passedNextStage") is None
                else int(boolean(item.get("passedNextStage")))
            ),
        })
        photos = unique_strings([
            *(item.get("photos") or []), item.get("photo"), item.get("primaryPhoto")
        ])
        for photo_index, url in enumerate(photos):
            insert(target, "performance_photos", {
                "id": sid("performance-photo", f"{legacy_id}:{url}"),
                "performance_id": legacy_id, "image_url": url, "sort_order": photo_index,
            })

    # One winner per season, including unknown winner slots
    winners = {}
    for item in participants:
        if not boolean(item.get("winner")):
            continue
        number = season_key(item.get("season"))
        key = norm(" ".join(x for x in (
            text(item.get("firstName")).strip(), text(item.get("lastName")).strip()
        ) if x))
        if number in winners and winners[number] != key:
            raise RuntimeError(f"Multiple winners flagged for season {number}")
        winners[number] = key
    for number in seasons:
        key = winners.get(number)
        insert(target, "season_winners", {
            "id": sid("season-winner", number),
            "season_id": season_ids[int(number) if number.isdigit() else 0],
            "contestant_id": contestant_ids[key] if key else None,
            "status": "confirmed" if key else "unknown",
            "notes": "",
        })

    # Episode guests, deduplicated by season + episode + guest name
    guests_seen = set()
    for item in participants:
        number, title = season_key(item.get("season")), text(item.get("episode")).strip()
        for guest in item.get("starGuests") or []:
            name = text(guest.get("name")).strip()
            if not name:
                continue
            key = (number, title, norm(name))
            if key in guests_seen:
                continue
            guests_seen.add(key)
            insert(target, "episode_guests", {
                "id": sid("episode-guest", ":".join(key)),
                "episode_id": episode_ids[(number, title)],
                "name": name, "photo_url": guest.get("photo") or None,
                "sort_order": len(guests_seen) - 1,
            })

    # Experts and tags
    tag_ids = {}
    for i, name in enumerate(unique_strings(tags_source)):
        tag_id = sid("expert-tag", norm(name))
        tag_ids[norm(name)] = tag_id
        insert(target, "expert_tags", {"id": tag_id, "name": name, "sort_order": i})
    for i, expert in enumerate(experts):
        expert_id = text(expert.get("id")).strip() or sid("expert", expert.get("name", i))
        insert(target, "experts", {
            "id": expert_id, "name": text(expert.get("name")),
            "photo_url": expert.get("photo") or None,
            "bio": text(expert.get("bio")),
            "is_leader": int(boolean(expert.get("leader"))),
            "is_host": int(boolean(expert.get("host"))), "sort_order": i,
        })
        for tag in unique_strings(expert.get("tags") or []):
            key = norm(tag)
            if key not in tag_ids:
                tag_ids[key] = sid("expert-tag", key)
                insert(target, "expert_tags", {
                    "id": tag_ids[key], "name": tag, "sort_order": len(tag_ids) - 1,
                })
            insert(target, "expert_tag_assignments", {
                "expert_id": expert_id, "tag_id": tag_ids[key],
            })

    # Events and event participants
    for i, event in enumerate(events):
        event_id = text(event.get("id")).strip() or sid("event", event.get("title", i))
        date_time = event.get("dateTime")
        if not date_time:
            raise RuntimeError(f"Event has no dateTime: {event.get('title')}")
        insert(target, "events", {
            "id": event_id, "title": text(event.get("title")),
            "date_time": date_time, "description": text(event.get("description")),
            "is_published": 1, "sort_order": i,
        })
        for j, profile in enumerate(event.get("profiles") or []):
            name = text(profile).strip()
            if not name:
                continue
            insert(target, "event_participants", {
                "id": sid("event-participant", f"{event_id}:{j}:{name}"),
                "event_id": event_id, "contestant_id": contestant_ids.get(norm(name)),
                "display_name": name, "sort_order": j,
            })

    # Articles and all structured attachment metadata
    for article in source.execute("SELECT * FROM articles ORDER BY slug"):
        status = article["status"]
        if status not in ("draft", "published"):
            status = "published" if article["published_at"] else "draft"
        insert(target, "articles", {
            "slug": article["slug"], "title": article["title"],
            "summary": article["summary"] or "", "content": article["content"],
            "cover_image": article["cover_image"], "status": status,
            "created_at": article["created_at"], "updated_at": article["updated_at"],
            "published_at": article["published_at"],
        })
        attachments = parsed(article["attachments_json"], [])
        if not isinstance(attachments, list):
            raise RuntimeError(f"Article attachments are not a list: {article['slug']}")
        for i, block in enumerate(attachments):
            kind = text(block.get("type")).strip()
            if not kind:
                raise RuntimeError(f"Attachment has no type: {article['slug']}[{i}]")
            attachment_id = text(block.get("id")).strip() or sid(
                "article-attachment", f"{article['slug']}:{i}"
            )
            insert(target, "article_attachments", {
                "id": attachment_id, "article_slug": article["slug"],
                "attachment_type": kind,
                "file_url": block.get("url") if kind == "image" else None,
                "alt_text": text(block.get("name")),
                "sort_order": i,
                "metadata_json": json.dumps(block, ensure_ascii=False, separators=(",", ":")),
            })

    # Source option IDs may repeat across different polls. Keep a per-poll
    # mapping to globally unique target IDs and reuse it when migrating votes.
    poll_option_id_map = {}

    # Poll creator. All required text/timestamp columns are supplied.
    def create_poll(poll_id, scope, title, options, max_selections=1,
                    status="closed", created_at=None, ends_at=None,
                    article_slug=None, season_id=None, episode_id=None,
                    people=None, description=""):
        if not created_at:
            raise RuntimeError(f"Poll has no reliable created_at timestamp: {poll_id}")
        insert(target, "polls", {
            "id": poll_id, "scope": scope, "article_slug": article_slug,
            "title": text(title) or "Опрос", "description": text(description),
            "max_selections": max(1, int(max_selections or 1)),
            "season_id": season_id, "episode_id": episode_id,
            "status": status, "starts_at": None, "ends_at": ends_at,
            "created_at": created_at, "updated_at": created_at,
        })
        seen_options = set()
        for i, option in enumerate(options or []):
            oid = text(option.get("id")).strip()
            label = text(option.get("label")).strip()
            if not oid or oid in seen_options:
                raise RuntimeError(f"Poll option missing/duplicate ID: {poll_id} / {oid}")
            seen_options.add(oid)
            target_option_id = sid("poll-option", f"{poll_id}:{oid}")
            poll_option_id_map[(poll_id, oid)] = target_option_id
            insert(target, "poll_options", {
                "id": target_option_id, "poll_id": poll_id,
                "label": label or oid, "sort_order": i,
            })
        for i, person in enumerate(people or []):
            name = text(person).strip()
            if name:
                insert(target, "poll_participants", {
                    "id": sid("poll-participant", f"{poll_id}:{i}:{name}"),
                    "poll_id": poll_id, "contestant_id": contestant_ids.get(norm(name)),
                    "display_name": name, "sort_order": i,
                })

    # Article polls
    article_poll_map = {}
    for row in source.execute("SELECT * FROM article_polls"):
        data = parsed(row["poll_json"], {})
        slug = row["article_slug"]
        poll_id = sid("article-poll", slug)
        article_poll_map[slug] = poll_id
        create_poll(
            poll_id, "article", data.get("question") or "Опрос",
            data.get("options") or [], data.get("maxSelections", 1),
            "active", row["updated_at"], article_slug=slug,
        )

    # Current site polls
    current_poll_ids = set()
    for poll in site_polls:
        poll_id = text(poll.get("id")).strip()
        if not poll_id:
            raise RuntimeError("Current site poll has no ID")
        current_poll_ids.add(poll_id)
        number = season_key(poll.get("season")) if poll.get("season") else ""
        season_id = season_ids.get(int(number) if number.isdigit() else 0) if number else None
        title = text(poll.get("episode")).strip()
        episode_id = episode_ids.get((number, title)) if number and title else None
        ends_at = poll.get("endAt")
        status = "active" if boolean(poll.get("active")) else "closed"
        if ends_at:
            try:
                end = datetime.fromisoformat(ends_at.replace("Z", "+00:00"))
                if end.tzinfo is None:
                    end = end.replace(tzinfo=timezone.utc)
                if end < datetime.now(timezone.utc):
                    status = "closed"
            except ValueError:
                report["warnings"].append(f"Unparseable poll endAt: {poll_id}: {ends_at}")
        create_poll(
            poll_id, "site", poll.get("title") or "Опрос",
            poll.get("options") or [], poll.get("maxSelections", 1),
            status, poll.get("createdAt"), ends_at,
            season_id=season_id, episode_id=episode_id,
            people=poll.get("participants") or [],
        )

    # Legacy polls referenced by vote tables but absent from app_state.
    vote_poll_ids = set()
    for table in ("site_poll_votes", "site_poll_multi_votes"):
        vote_poll_ids.update(
            row["poll_id"] for row in source.execute(f'SELECT DISTINCT poll_id FROM "{table}"')
        )
    legacy_poll_ids = vote_poll_ids - current_poll_ids
    for poll_id in sorted(legacy_poll_ids):
        option_ids = set()
        grouped = defaultdict(set)
        dates = []
        for table in ("site_poll_votes", "site_poll_multi_votes"):
            for row in source.execute(
                f'SELECT voter_id, option_id, created_at FROM "{table}" WHERE poll_id=?',
                (poll_id,),
            ):
                option_ids.add(row["option_id"])
                grouped[row["voter_id"]].add(row["option_id"])
                if row["created_at"]:
                    dates.append(row["created_at"])
        if not dates:
            raise RuntimeError(f"Legacy poll has no vote timestamp for created_at: {poll_id}")
        options = [{"id": oid, "label": oid} for oid in sorted(option_ids)]
        max_choices = max((len(v) for v in grouped.values()), default=1)
        create_poll(
            poll_id, "site",
            "Архивный опрос (название недоступно в исходных данных)",
            options, max_choices, "closed", min(dates),
        )
        report["warnings"].append(
            f"Legacy poll {poll_id}: original title/labels unavailable; option IDs retained."
        )

    # Consolidate votes by poll + voter, preserving every distinct option.
    votes = {}
    for slug, poll_id in article_poll_map.items():
        for row in source.execute(
            "SELECT voter_id, option_ids_json, created_at FROM article_poll_votes WHERE article_slug=?",
            (slug,),
        ):
            key = (poll_id, row["voter_id"])
            choice_ids = parsed(row["option_ids_json"], [])
            if not isinstance(choice_ids, list):
                choice_ids = [choice_ids]
            votes[key] = {
                "created_at": row["created_at"],
                "options": {text(x) for x in choice_ids if text(x)},
            }

    for table in ("site_poll_votes", "site_poll_multi_votes"):
        for row in source.execute(
            f'SELECT poll_id, voter_id, option_id, created_at FROM "{table}"'
        ):
            key = (row["poll_id"], row["voter_id"])
            if key not in votes:
                votes[key] = {"created_at": row["created_at"], "options": set()}
            votes[key]["options"].add(row["option_id"])
            old, new = votes[key]["created_at"], row["created_at"]
            if new and (not old or new < old):
                votes[key]["created_at"] = new

    options_by_poll = defaultdict(set)
    for row in target.execute("SELECT poll_id, id FROM poll_options"):
        options_by_poll[row["poll_id"]].add(row["id"])
    for (poll_id, voter_id), vote in votes.items():
        if not vote["created_at"]:
            raise RuntimeError(f"Vote missing created_at: {poll_id}/{voter_id}")
        vote_id = sid("poll-vote", f"{poll_id}:{voter_id}")
        insert(target, "poll_votes", {
            "id": vote_id, "poll_id": poll_id,
            "voter_id": voter_id, "created_at": vote["created_at"],
        })
        for option_id in sorted(vote["options"]):
            target_option_id = poll_option_id_map.get((poll_id, option_id))
            if not target_option_id:
                raise RuntimeError(
                    f"Vote references unknown option: {poll_id}/{voter_id}/{option_id}"
                )
            if target_option_id not in options_by_poll[poll_id]:
                raise RuntimeError(
                    f"Mapped poll option is missing: {poll_id}/{voter_id}/{option_id}"
                )
            insert(target, "poll_vote_options", {
                "vote_id": vote_id, "poll_id": poll_id, "option_id": target_option_id,
            })

    # Performance votes
    for row in source.execute("SELECT * FROM performance_votes"):
        performance_id = text(row["performance_id"])
        choice = text(row["choice"]).strip().lower()
        if performance_id not in performance_ids:
            raise RuntimeError(f"Vote references missing performance: {performance_id}")
        if choice not in {"yes", "no"}:
            raise RuntimeError(f"Unexpected performance vote choice: {choice}")
        insert(target, "performance_votes", {
            "performance_id": performance_id, "voter_id": row["voter_id"],
            "choice": choice, "created_at": row["created_at"],
        })

    # Feedback
    for row in source.execute("SELECT * FROM site_feedback"):
        insert(target, "site_feedback", {
            "id": row["id"], "name": row["name"] or "",
            "message": row["message"], "created_at": row["created_at"],
        })

    # Version history
    for version in versions:
        version_id = text(version.get("id")).strip() or sid(
            "site-version", version.get("version")
        )
        release_date = version.get("date")
        if not release_date:
            raise RuntimeError(f"Version has no release date: {version.get('version')}")
        insert(target, "site_versions", {
            "id": version_id, "version": text(version.get("version")),
            "release_date": release_date, "created_at": release_date,
        })
        for i, change in enumerate(version.get("changes") or []):
            insert(target, "site_version_changes", {
                "id": sid("version-change", f"{version_id}:{i}:{change}"),
                "version_id": version_id, "category": change_category(change),
                "description": text(change), "sort_order": i,
            })

    # Settings
    insert(target, "app_settings", {
        "key": "maintenance_mode",
        "value": json.dumps(state.get("maintenance_mode", False), ensure_ascii=False),
    })
    target.commit()


def validate(source, target):
    fk = target.execute("PRAGMA foreign_key_check").fetchall()
    if fk:
        raise RuntimeError("Foreign key check failed: " + json.dumps(
            [tuple(row) for row in fk], ensure_ascii=False
        ))
    report["checks"].append("Foreign key check: PASS")

    state = app_state(source)
    expected = {
        "performances": len(state.get("participants") or []),
        "performance_votes": source_count(source, "performance_votes"),
        "articles": source_count(source, "articles"),
        "site_feedback": source_count(source, "site_feedback"),
        "events": len(state.get("events") or []),
        "experts": len(state.get("experts") or []),
    }
    for table, count in expected.items():
        actual = target.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]
        if actual != count:
            raise RuntimeError(f"{table} count mismatch: source={count}, target={actual}")
        report["checks"].append(f"{table}: {actual}/{count} PASS")

    source_attachment_rows = []
    for row in source.execute("SELECT slug, attachments_json FROM articles ORDER BY slug"):
        blocks = parsed(row["attachments_json"], [])
        if not isinstance(blocks, list):
            raise RuntimeError(f"Invalid attachment list in {row['slug']}")
        source_attachment_rows.extend(
            (row["slug"], i, json.dumps(block, ensure_ascii=False, separators=(",", ":")))
            for i, block in enumerate(blocks)
        )
    target_attachment_rows = [
        (r["article_slug"], r["sort_order"], r["metadata_json"])
        for r in target.execute(
            "SELECT article_slug, sort_order, metadata_json FROM article_attachments "
            "ORDER BY article_slug, sort_order"
        )
    ]
    if source_attachment_rows != target_attachment_rows:
        raise RuntimeError("Attachment metadata preservation check failed")
    report["checks"].append(
        f"Article attachments: {len(target_attachment_rows)}/{len(source_attachment_rows)} "
        "and metadata preservation PASS"
    )

    source_article_voters = source_count(source, "article_poll_votes")
    target_article_voters = target.execute(
        "SELECT COUNT(*) FROM poll_votes WHERE poll_id IN "
        "(SELECT id FROM polls WHERE scope='article')"
    ).fetchone()[0]
    if source_article_voters != target_article_voters:
        raise RuntimeError(
            f"Article poll voter mismatch: source={source_article_voters}, target={target_article_voters}"
        )
    report["checks"].append(
        f"Article poll voters: {target_article_voters}/{source_article_voters} PASS"
    )

    unique_site_choices = set()
    for table in ("site_poll_votes", "site_poll_multi_votes"):
        for row in source.execute(f'SELECT poll_id, voter_id, option_id FROM "{table}"'):
            unique_site_choices.add((row["poll_id"], row["voter_id"], row["option_id"]))
    target_site_choices = target.execute(
        "SELECT COUNT(*) FROM poll_vote_options WHERE poll_id IN "
        "(SELECT id FROM polls WHERE scope='site')"
    ).fetchone()[0]
    if len(unique_site_choices) != target_site_choices:
        raise RuntimeError(
            f"Site poll choices mismatch: unique source={len(unique_site_choices)}, "
            f"target={target_site_choices}"
        )
    report["checks"].append(
        f"Site poll choices: {target_site_choices}/{len(unique_site_choices)} PASS"
    )

    target_tables = {
        row["name"]: target.execute(f'SELECT COUNT(*) FROM "{row["name"]}"').fetchone()[0]
        for row in target.execute(
            "SELECT name FROM sqlite_master WHERE type='table' "
            "AND name NOT LIKE 'sqlite_%' ORDER BY name"
        )
    }
    report["target"] = {
        "tables": target_tables,
        "table_count": len(target_tables),
        "foreign_key_errors": 0,
    }
    if "article_reactions" in target_tables or "site_visits" in target_tables:
        raise RuntimeError("Excluded legacy tables unexpectedly exist in target schema")


def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    source = load_source()
    target = load_target()
    try:
        migrate(source, target)
        validate(source, target)
        dump = "\n".join(target.iterdump()) + "\n"
        OUT_SQL.write_text(dump, encoding="utf-8")
        report["status"] = "SUCCESS"
        report["output_sql"] = str(OUT_SQL)
        report["output_sql_bytes"] = OUT_SQL.stat().st_size
        report["warnings_count"] = len(report["warnings"])
        OUT_REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print("=== V2 IMPORT GENERATION ===")
        print("STATUS: SUCCESS")
        print(f"SQL: {OUT_SQL}")
        print(f"SQL size: {OUT_SQL.stat().st_size:,} bytes")
        print(f"Report: {OUT_REPORT}")
        print("\n=== CHECKS ===")
        for item in report["checks"]:
            print(f"[PASS] {item}")
        print("\n=== TARGET ROW COUNTS ===")
        for table, count in report["target"]["tables"].items():
            print(f"{table}: {count}")
        print("\n=== WARNINGS ===")
        print("\n".join(report["warnings"]) if report["warnings"] else "None")
        print("\nNo Cloudflare connection was made.")
        print("No D1 database was modified.")
    except Exception as exc:
        report["status"] = "FAILED"
        report["error"] = str(exc)
        OUT_REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print("=== IMPORT GENERATION FAILED ===")
        print(str(exc))
        print(f"Diagnostic report: {OUT_REPORT}")
        raise
    finally:
        source.close()
        target.close()


if __name__ == "__main__":
    main()
