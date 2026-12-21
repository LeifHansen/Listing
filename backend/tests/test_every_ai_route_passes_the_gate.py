"""Every route that can send a seller's photos or words to an AI provider
passes the AI gate, and a new one cannot be added without it (audit AI-04).

The gate (deps.ai_gate) is one line at the top of a handler, so the way it
goes missing is a new route, or a new call in an old one, that nobody
gated. This reads main.py and routers/*.py, follows each route through the
functions of its own file, and fails for any route that reaches a provider
call without calling deps.ai_gate itself -- unless it is listed below with
the reason it needs none.

The orientation screen is not counted here: it asks nothing outside a scope
that says the seller may send (services/orient, and
test_a_plain_upload_sends_no_photo_anywhere).
"""
from __future__ import annotations

import ast
from pathlib import Path

from backend import config

BACKEND = Path(__file__).resolve().parents[1]
FILES = [BACKEND / "main.py", *sorted((BACKEND / "routers").glob("*.py"))]

# The modules whose functions call a provider, and the ones of their names
# that do not (pure helpers: error wording, settings, string work).
PROVIDERS = {"claude_ai", "google_ai", "google_lookup", "imagesearch"}
NO_CALL = {"ai_error_message", "is_ai_error", "merged_group_name",
           "tag_crops", "enabled", "failed", "top_price", "usable"}
# Provider calls made through another service.
VIA = {("etsy_service", "suggest_taxonomy")}

# Routes that reach a provider call and need no gate of their own, and why.
EXEMPT: dict[str, str] = {}

_VERBS = {"get", "post", "put", "patch", "delete"}


def _routes_and_functions(path: Path):
    tree = ast.parse(path.read_text(encoding="utf-8"))
    funcs, routes = {}, []
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            funcs[node.name] = node
            for d in node.decorator_list:
                if (isinstance(d, ast.Call) and isinstance(d.func, ast.Attribute)
                        and d.func.attr in _VERBS and d.args
                        and isinstance(d.args[0], ast.Constant)):
                    routes.append((d.func.attr.upper(), d.args[0].value, node))
    return funcs, routes


def _own_nodes(fn):
    """The nodes of `fn`'s body, not those of functions defined inside it."""
    stack = list(fn.body)
    while stack:
        node = stack.pop()
        yield node
        for child in ast.iter_child_nodes(node):
            if not isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef,
                                      ast.Lambda)):
                stack.append(child)


def _local_names(fn) -> set[str]:
    args = fn.args
    names = {a.arg for a in args.args + args.kwonlyargs + args.posonlyargs}
    for extra in (args.vararg, args.kwarg):
        if extra is not None:
            names.add(extra.arg)
    for node in ast.walk(fn):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            names.add(node.id)
    return names


def _provider_calls(fn) -> set[str]:
    found = set()
    for node in ast.walk(fn):
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
            pair = (node.value.id, node.attr)
            if (pair[0] in PROVIDERS and pair[1] not in NO_CALL) or pair in VIA:
                found.add(f"{pair[0]}.{pair[1]}")
    return found


def _reaches(name: str, funcs: dict, seen: set) -> set[str]:
    if name in seen:
        return set()
    seen.add(name)
    fn = funcs[name]
    out = _provider_calls(fn)
    local = _local_names(fn)
    for node in ast.walk(fn):
        if (isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load)
                and node.id in funcs and node.id not in local):
            out |= _reaches(node.id, funcs, seen)
    return out


def _is_gate(node) -> bool:
    return (isinstance(node, ast.Attribute) and node.attr == "ai_gate"
            and isinstance(node.value, ast.Name) and node.value.id == "deps")


def _gate_calls(fn) -> list[tuple[ast.Call, ast.expr]]:
    """(call, the kind of work it names) for each deps.ai_gate(request, kind)
    and each run_in_threadpool(deps.ai_gate, request, kind) in `fn`."""
    found = []
    for n in _own_nodes(fn):
        if not isinstance(n, ast.Call):
            continue
        if _is_gate(n.func) and len(n.args) >= 2:
            found.append((n, n.args[1]))
        elif n.args and _is_gate(n.args[0]) and len(n.args) >= 3:
            found.append((n, n.args[2]))
    return found


def _ai_routes():
    for path in FILES:
        funcs, routes = _routes_and_functions(path)
        for verb, route, fn in routes:
            reached = _reaches(fn.name, funcs, set())
            if reached:
                yield f"{verb} {route}", fn, reached


def test_every_route_that_reaches_an_ai_provider_passes_the_gate():
    ungated = {}
    for route, fn, reached in _ai_routes():
        if not _gate_calls(fn) and route not in EXEMPT:
            ungated[route] = sorted(reached)
    assert ungated == {}, (
        "These routes reach an AI provider without deps.ai_gate (add the gate "
        "at the top of the handler, or list the route in EXEMPT with the "
        f"reason it needs none): {ungated}")


def test_the_scan_finds_the_routes_it_is_meant_to_guard():
    """If the scan stopped seeing routes, the test above would pass for
    nothing."""
    routes = {route for route, _fn, _reached in _ai_routes()}
    for expected in ("POST /api/refine", "POST /api/identify/{session_id}",
                     "POST /api/bulk/upload", "POST /api/shelf-scan",
                     "POST /api/upload", "POST /api/listings/enrich",
                     "POST /api/etsy/suggest-taxonomy/{session_id}"):
        assert expected in routes


def test_every_gate_names_a_kind_of_work_that_has_limits():
    for _route, fn, _reached in _ai_routes():
        for call, cls in _gate_calls(fn):
            assert isinstance(cls, ast.Constant), ast.unparse(call)
            assert cls.value in config.AI_LIMITS, ast.unparse(call)


def test_nothing_is_exempt_without_a_reason():
    for route, reason in EXEMPT.items():
        assert reason.strip(), route
