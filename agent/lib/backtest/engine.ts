// Executed in the network-denied Python analysis VM. Generated rules receive
// immutable observations through the simulated decision date only.
export const backtestEngine = String.raw`
import ast
import math
from types import MappingProxyType


def compile_rule(source):
    tree = ast.parse(source)
    definitions = [node for node in tree.body if isinstance(node, ast.FunctionDef)]
    if not definitions or len(definitions) != len(tree.body):
        raise ValueError("Use function definitions only, including decide(context).")
    blocked = (ast.Import, ast.ImportFrom, ast.ClassDef, ast.Global, ast.Nonlocal,
               ast.Lambda, ast.Try, ast.TryStar, ast.With, ast.AsyncWith,
               ast.AsyncFunctionDef, ast.Await, ast.Yield, ast.YieldFrom)
    methods = {"get", "items", "keys", "values", "append", "extend", "pop", "sort",
               "reverse", "copy", "add", "discard", "count", "index", "startswith",
               "endswith", "lower", "upper", "strip", "split", "join"}
    for node in ast.walk(tree):
        if isinstance(node, blocked):
            raise ValueError("Use pure Python arithmetic and collections in the strategy.")
        if isinstance(node, ast.Attribute) and node.attr not in methods:
            raise ValueError("Unsupported attribute in strategy: " + node.attr)
        if isinstance(node, (ast.FunctionDef, ast.Name, ast.arg)):
            name = getattr(node, "name", getattr(node, "id", getattr(node, "arg", "")))
            if name.startswith("_"):
                raise ValueError("Use public names in the strategy.")
        if isinstance(node, ast.FunctionDef) and node.decorator_list:
            raise ValueError("Use plain function definitions.")
    builtins = {function.__name__: function for function in (
        abs, all, any, bool, dict, enumerate, filter, float, int, len, list, map,
        max, min, next, range, reversed, round, set, sorted, str, sum, tuple, zip
    )}
    scope = {"__builtins__": builtins, "sqrt": math.sqrt, "log": math.log, "exp": math.exp}
    exec(compile(tree, "<strategy>", "exec"), scope)
    if not callable(scope.get("decide")):
        raise ValueError("Define decide(context) to return the target weights.")
    return scope["decide"]


def freeze(value):
    if isinstance(value, dict):
        return MappingProxyType({key: freeze(item) for key, item in value.items()})
    if isinstance(value, list):
        return tuple(map(freeze, value))
    return value


def read_orders(output, symbols, day):
    if not isinstance(output, dict) or set(output) - {"targets", "reason"}:
        raise ValueError(day + ": return a dictionary with targets and optional reason.")
    targets = output.get("targets")
    reason = output.get("reason", "")
    if not isinstance(targets, dict) or set(targets) - set(symbols):
        raise ValueError(day + ": targets must use the supplied symbols.")
    if any(type(value) not in (int, float) or not 0 <= value <= 1 for value in targets.values()):
        raise ValueError(day + ": weights must be finite numbers from 0 to 1.")
    if sum(targets.values()) > 1.000000001:
        raise ValueError(day + ": target weights must sum to at most 1.")
    if not isinstance(reason, str) or len(reason) > 200:
        raise ValueError(day + ": reason must be a string of at most 200 characters.")
    return targets, reason


def portfolio(symbols):
    return {"cash": 100.0, "positions": {symbol: {
        "quantity": 0.0, "average_price": 0.0, "entry_session": None
    } for symbol in symbols}}


def value(account, prices):
    return account["cash"] + sum(p["quantity"] * prices[s] for s, p in account["positions"].items())


def fill(account, targets, prices, fee, session, dates, reason, trades):
    equity = value(account, prices)
    changes = {s: equity * weight / prices[s] - account["positions"][s]["quantity"]
               for s, weight in targets.items()}
    buy_cost = sum(change * prices[s] * (1 + fee) for s, change in changes.items() if change > 0)
    for side in (-1, 1):
        scale = min(1.0, max(0.0, account["cash"]) / buy_cost) if side > 0 and buy_cost else 1.0
        for symbol in sorted(changes):
            change = changes[symbol]
            if side * change < 1e-10:
                continue
            price = prices[symbol]
            quantity = change * scale if side > 0 else change
            if abs(quantity) < 1e-10:
                continue
            position = account["positions"][symbol]
            previous = position["quantity"]
            remaining = previous + quantity
            if side > 0:
                position["average_price"] = (previous * position["average_price"] + quantity * price) / remaining
                if previous == 0:
                    position["entry_session"] = session
            elif remaining < 1e-10:
                remaining = 0.0
                position.update(average_price=0.0, entry_session=None)
            position["quantity"] = remaining
            cost = abs(quantity) * price * fee
            account["cash"] -= quantity * price + cost
            if trades is not None:
                if len(trades) >= 2000:
                    raise ValueError("Too many fills for one run. Shorten the period or reduce turnover.")
                trades.append({"signalDate": dates[session - 1], "date": dates[session],
                               "symbol": symbol, "side": "buy" if side > 0 else "sell",
                               "price": price, "quantity": abs(quantity), "cost": cost,
                               "reason": reason})


def run(job):
    decide = compile_rule(job["code"])
    history = job["history"]
    symbols = job["symbols"]
    dates = [bar["date"] for bar in history[symbols[0]]]
    history = {s: tuple(map(freeze, rows)) for s, rows in history.items()}
    events = sorted(job["events"], key=lambda row: row["visibleDate"])
    visible_events = []
    event_index = 0
    params = freeze(job["parameters"])
    account = portfolio(symbols)
    hold = portfolio(symbols)
    compare = {symbol: 1 / len(symbols) for symbol in symbols}
    fee = job["feeBps"] / 10000
    pending, reason = {}, ""
    curve, trades = [], []
    for session, day in enumerate(dates):
        if day > job["through"]:
            break
        while event_index < len(events) and events[event_index]["visibleDate"] <= day:
            visible_events.append(freeze(events[event_index]))
            event_index += 1
        if day < job["from"]:
            continue
        opens = {s: history[s][session]["open"] for s in symbols}
        closes = {s: history[s][session]["close"] for s in symbols}
        if not curve:
            fill(hold, compare, opens, fee, session, dates, "", None)
        fill(account, pending, opens, fee, session, dates, reason, trades)
        equity = value(account, closes)
        curve.append({"date": day, "equity": round(equity, 8), "benchmark": round(value(hold, closes), 8)})
        context = {"date": day, "session": session, "symbols": tuple(symbols),
                   "history": {s: history[s][:session + 1] for s in symbols},
                   "events": tuple(visible_events), "positions": freeze(account["positions"]),
                   "cash": account["cash"], "equity": equity, "parameters": params}
        try:
            decision = decide(context)
        except Exception as error:
            raise ValueError(day + ": could not evaluate strategy (" + type(error).__name__ + ").") from None
        pending, reason = read_orders(decision, symbols, day)
    return {"curve": curve, "trades": trades}


try:
    emit({"status": "ok", **run(load_rows())})
except (ValueError, SyntaxError, TypeError, OverflowError) as error:
    emit({"status": "error", "message": str(error)[:500]})
`;
