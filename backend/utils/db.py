import os
import uuid
from datetime import datetime, timezone

import aiosqlite
from dotenv import load_dotenv

load_dotenv()

DB_PATH = "conversations.db"


async def init_db():
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
        """)
        await db.execute("PRAGMA foreign_keys = ON")
        await db.commit()


# --- Projects ---


async def create_project(name: str) -> tuple[str, str]:
    """Create a new project. Returns (project_id, created_at)."""
    project_id = uuid.uuid4().hex
    now = datetime.now(timezone.utc).isoformat()
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute(
            "INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)",
            (project_id, name, now),
        )
        await db.commit()
    return project_id, now


async def delete_project(project_id: str) -> bool:
    """Delete a project and all its conversations/messages. Returns True if deleted."""
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute("PRAGMA foreign_keys = ON")
        cursor = await db.execute(
            "DELETE FROM projects WHERE id = ?", (project_id,)
        )
        await db.commit()
        return cursor.rowcount > 0


async def list_projects() -> list[dict]:
    """List all projects, newest first."""
    async with aiosqlite.connect(DB_PATH) as db:
        cursor = await db.execute(
            "SELECT id, name, created_at FROM projects ORDER BY created_at DESC"
        )
        rows = await cursor.fetchall()
    return [{"id": r[0], "name": r[1], "created_at": r[2]} for r in rows]
