import asyncio
import contextvars
import logging
import subprocess
from pathlib import Path
from typing import Optional

from langchain_core.tools import tool

from utils.config import get_secondary_client, get_secondary_model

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


# ---------------------------------------------------------------------------
# Tool 4: create_file
# ---------------------------------------------------------------------------


@tool
async def create_file(target_file: str, content: str) -> str:
    """Create a new file in the project workspace with the given content.

    Creates intermediate directories as needed. Fails if the file already exists —
    use edit_file to modify existing files.

    Args:
        target_file: Path for the new file, relative to the project root.
        content: The full content to write to the file.

    Returns:
        Success or error message.
    """
    try:
        resolved = _resolve_path(target_file)
        if resolved.exists():
            return (
                f"Error: File '{target_file}' already exists. "
                "Use edit_file to modify it."
            )

        resolved.parent.mkdir(parents=True, exist_ok=True)
        resolved.write_text(content, encoding="utf-8")

        line_count = len(content.splitlines())
        return f"Successfully created '{target_file}' ({line_count} lines)."
    except Exception as e:
        return f"Error creating file: {e}"


# ---------------------------------------------------------------------------
# Tool 5: edit_file  (uses a secondary LLM to apply the edit)
# ---------------------------------------------------------------------------

EDIT_APPLY_PROMPT = """\
You are a precise code editor. You will receive:
1. The ORIGINAL file content.
2. A short instruction describing the intended change.
3. A CODE EDIT where unchanged sections are represented by comments such as
   "// ... existing code ..." or "# ... existing code ...".

Your task: merge the code edit into the original file and return the COMPLETE
updated file content.

Rules:
- Replace each "... existing code ..." marker with the corresponding original code.
- Apply all changes exactly as described in the code edit.
- Return ONLY the raw file content — no explanations, no markdown fences.
- Preserve exact indentation and formatting of unchanged code."""

def _get_secondary_client():
    """Return an OpenAI-compatible client for the current provider."""
    return get_secondary_client()


def _get_secondary_model() -> str:
    """Return the secondary model name for the current provider."""
    return get_secondary_model()


@tool
async def edit_file(target_file: str, instructions: str, code_edit: str) -> str:
    """Edit an existing file using a secondary model to apply the change.

    Represent unchanged sections with "// ... existing code ..." (or the
    language-appropriate comment style). Include enough surrounding context
    so the change location is unambiguous.

    Args:
        target_file: Path to the file to modify, relative to the project root.
        instructions: One sentence describing the change (guides the applier model).
        code_edit: The minimal edit with "// ... existing code ..." for gaps.

    Returns:
        Success message with a summary, or an error message.
    """
    try:
        resolved = _resolve_path(target_file)
        if not resolved.exists():
            return f"Error: File '{target_file}' does not exist. Use create_file instead."
        if not resolved.is_file():
            return f"Error: '{target_file}' is not a file."

        original_content = resolved.read_text(encoding="utf-8", errors="replace")

        client = _get_secondary_client()
        response = await client.chat.completions.create(
            model=_get_secondary_model(),
            messages=[
                {"role": "system", "content": EDIT_APPLY_PROMPT},
                {
                    "role": "user",
                    "content": (
                        f"## Original file: {target_file}\n\n"
                        f"```\n{original_content}\n```\n\n"
                        f"## Instruction\n{instructions}\n\n"
                        f"## Code edit\n```\n{code_edit}\n```"
                    ),
                },
            ],
            temperature=0,
        )

        new_content = response.choices[0].message.content
        if new_content is None:
            return "Error: The applier model returned no content."

        new_content = new_content.strip()

        # Strip markdown fences if the model added them
        if new_content.startswith("```"):
            lines = new_content.splitlines()
            if lines[-1].strip() == "```":
                new_content = "\n".join(lines[1:-1])

        # Ensure trailing newline
        if not new_content.endswith("\n"):
            new_content += "\n"

        resolved.write_text(new_content, encoding="utf-8")

        orig_line_count = len(original_content.splitlines())
        new_line_count = len(new_content.splitlines())
        delta = new_line_count - orig_line_count

        summary = f"Successfully edited '{target_file}'."
        if delta > 0:
            summary += f" (+{delta} lines)"
        elif delta < 0:
            summary += f" ({delta} lines)"

        return summary
    except Exception as e:
        return f"Error editing file: {e}"


# ---------------------------------------------------------------------------
# Tool 6: run_terminal_command
# ---------------------------------------------------------------------------


@tool
async def run_terminal_command(command: str, is_background: bool = False) -> str:
    """Run a terminal command in the project workspace directory.

    Use this to build, test, install dependencies, run scripts, or inspect git state.

    Args:
        command: The terminal command to execute (single line).
        is_background: If true, start in the background and return immediately with the PID.

    Returns:
        Command output (stdout + stderr), or a background process PID message.
    """
    try:
        project_dir = current_project_dir.get()

        if is_background:
            process = await asyncio.create_subprocess_shell(
                command,
                cwd=str(project_dir),
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            return f"Background process started (PID {process.pid})."

        process = await asyncio.create_subprocess_shell(
            command,
            cwd=str(project_dir),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )

        try:
            stdout, stderr = await asyncio.wait_for(
                process.communicate(), timeout=30
            )
        except asyncio.TimeoutError:
            process.kill()
            return "Error: Command timed out after 30 seconds."

        output = ""
        if stdout:
            output += stdout.decode(errors="replace")
        if stderr:
            output += ("\n" if output else "") + stderr.decode(errors="replace")

        if process.returncode != 0:
            output += f"\n(Exit code: {process.returncode})"

        return output.strip() if output.strip() else "(No output)"
    except Exception as e:
        return f"Error running command: {e}"


# ---------------------------------------------------------------------------
# All tools for the agent
# ---------------------------------------------------------------------------

BASE_TOOLS = [
    list_dir,
    read_file,
    grep_search,
    create_file,
    edit_file,
    run_terminal_command,
]


def get_available_tools() -> list:
    """Return the list of tools available to the agent."""
    return list(BASE_TOOLS)
