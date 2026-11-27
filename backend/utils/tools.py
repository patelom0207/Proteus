import contextvars
import logging
import subprocess
from pathlib import Path
from typing import Optional

from langchain_core.tools import tool

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# Context variable holding the current project workspace path (set per-request)
current_project_dir: contextvars.ContextVar[Path] = contextvars.ContextVar(
    "current_project_dir"
)

DEMO_CODE_BASE = Path(__file__).parent.parent / "demo_code"


def _resolve_path(relative_path: str) -> Path:
    """Resolve a relative path within the current project workspace.

    Raises ValueError if the resolved path escapes the project directory.
    """
    project_dir = current_project_dir.get()
    resolved = (project_dir / relative_path).resolve()
    if not str(resolved).startswith(str(project_dir.resolve())):
        raise ValueError(f"Path '{relative_path}' escapes the project workspace")
    return resolved


# ---------------------------------------------------------------------------
# Tool 1: list_dir
# ---------------------------------------------------------------------------


@tool
async def list_dir(relative_workspace_path: str = ".") -> str:
    """List the contents of a directory in the project workspace.

    Use this to understand project structure before searching or reading files.

    Args:
        relative_workspace_path: Directory path relative to the project root. Defaults to "." for the project root.

    Returns:
        A listing of files and directories.
    """
    try:
        resolved = _resolve_path(relative_workspace_path)
        if not resolved.exists():
            return f"Error: Directory '{relative_workspace_path}' does not exist."
        if not resolved.is_dir():
            return f"Error: '{relative_workspace_path}' is not a directory."

        entries = sorted(resolved.iterdir())
        lines = []
        for entry in entries:
            if entry.name.startswith("."):
                continue
            suffix = "/" if entry.is_dir() else ""
            lines.append(f"{entry.name}{suffix}")

        if not lines:
            return f"Directory '{relative_workspace_path}' is empty."
        return "\n".join(lines)
    except Exception as e:
        return f"Error listing directory: {e}"


# ---------------------------------------------------------------------------
# Tool 2: read_file
# ---------------------------------------------------------------------------


@tool
async def read_file(
    target_file: str,
    should_read_entire_file: bool = False,
    start_line_one_indexed: int = 1,
    end_line_one_indexed_inclusive: int = 250,
) -> str:
    """Read a specific line range from a file in the project workspace (max 250 lines).

    Re-run with a different range if the missing lines might contain required context
    (imports, definitions, etc.).

    Args:
        target_file: Path to the file, relative to the project root.
        should_read_entire_file: If true, read the entire file (only for small files).
        start_line_one_indexed: Start line (1-indexed). Default 1.
        end_line_one_indexed_inclusive: End line (1-indexed, inclusive). Default 250.

    Returns:
        The requested lines with line numbers, plus a summary of what's outside the range.
    """
    try:
        resolved = _resolve_path(target_file)
        if not resolved.exists():
            return f"Error: File '{target_file}' does not exist."
        if not resolved.is_file():
            return f"Error: '{target_file}' is not a file."

        content = resolved.read_text(encoding="utf-8", errors="replace")
        lines = content.splitlines()
        total = len(lines)

        if should_read_entire_file:
            start_line_one_indexed = 1
            end_line_one_indexed_inclusive = total

        start = max(1, start_line_one_indexed)
        end = min(total, end_line_one_indexed_inclusive)

        # Enforce 250-line limit unless reading entire file
        if end - start + 1 > 250 and not should_read_entire_file:
            end = start + 249

        selected = lines[start - 1 : end]
        numbered = [f"{i}: {line}" for i, line in enumerate(selected, start=start)]

        result = f"File: {target_file} ({total} lines total)\n"
        if start > 1:
            result += f"... ({start - 1} lines above) ...\n"
        result += "\n".join(numbered)
        if end < total:
            result += f"\n... ({total - end} lines below) ..."

        return result
    except Exception as e:
        return f"Error reading file: {e}"


# ---------------------------------------------------------------------------
# Tool 3: grep_search
# ---------------------------------------------------------------------------


@tool
async def grep_search(
    query: str,
    include_pattern: Optional[str] = None,
    exclude_pattern: Optional[str] = None,
    case_sensitive: bool = True,
) -> str:
    """Fast regex search across files in the project workspace (ripgrep).

    Results are capped at 50 matches. Preferred over broad reading when you know the
    exact string, symbol name, or pattern to find.

    Args:
        query: Regex pattern to search for.
        include_pattern: Glob to include (e.g. "*.ts", "*.json").
        exclude_pattern: Glob to exclude (e.g. "node_modules/**").
        case_sensitive: Whether the search is case-sensitive. Default true.

    Returns:
        Matching lines with file paths and line numbers, capped at 50 results.
    """
    try:
        project_dir = current_project_dir.get()
        cmd = ["rg", "--line-number", "--max-count", "50", "--no-heading"]

        if not case_sensitive:
            cmd.append("--ignore-case")
        if include_pattern:
            cmd.extend(["--glob", include_pattern])
        if exclude_pattern:
            cmd.extend(["--glob", f"!{exclude_pattern}"])

        cmd.append(query)
        cmd.append(".")

        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=15,
            cwd=str(project_dir),
        )

        output = result.stdout.strip()
        if not output:
            return "No matches found."

        lines = output.splitlines()
        if len(lines) >= 50:
            return "\n".join(lines[:50]) + "\n\n(Results capped at 50 matches)"
        return "\n".join(lines)
    except subprocess.TimeoutExpired:
        return "Error: Search timed out after 15 seconds."
    except FileNotFoundError:
        return "Error: ripgrep (rg) is not installed."
    except Exception as e:
        return f"Error searching: {e}"
