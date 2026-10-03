#!/usr/bin/env python3
"""Validate the exact live nftables shape of the WABP port-3200 guard."""

from __future__ import annotations

import json
import sys
from typing import Any


FAMILY = "inet"
TABLE = "topomare_wabp_port_guard"


def reject(message: str) -> None:
    raise ValueError(message)


def match_expression(expression: Any, *, operator: str, left: Any, right: Any) -> bool:
    return expression == {"match": {"op": operator, "left": left, "right": right}}


def validate_rule(rule: dict[str, Any], chain: str) -> None:
    if rule.get("family") != FAMILY or rule.get("table") != TABLE:
        reject("rule is outside the exact WABP guard table")
    if rule.get("chain") != chain:
        reject(f"unexpected rule chain: {rule.get('chain')!r}")
    if set(rule) - {"family", "table", "chain", "handle", "expr"}:
        reject(f"unexpected rule metadata in {chain}")

    expressions = rule.get("expr")
    expected_length = 4 if chain == "input_guard" else 5
    if not isinstance(expressions, list) or len(expressions) != expected_length:
        reject(f"{chain} must contain exactly {expected_length} expressions")

    if chain == "input_guard":
        first_expected = match_expression(
            expressions[0],
            operator="!=",
            left={"meta": {"key": "iifname"}},
            right="lo",
        )
        second_expected = match_expression(
            expressions[1],
            operator="==",
            left={"payload": {"protocol": "tcp", "field": "dport"}},
            right=3200,
        )
    else:
        first_expected = match_expression(
            expressions[0],
            operator="in",
            left={"ct": {"key": "status"}},
            right="dnat",
        )
        second_expected = match_expression(
            expressions[1],
            operator="==",
            left={"meta": {"key": "l4proto"}},
            right="tcp",
        )
        third_expected = match_expression(
            expressions[2],
            operator="==",
            left={"ct": {"key": "proto-dst", "dir": "original"}},
            right=3200,
        )
    if not first_expected:
        reject(f"unexpected first expression in {chain}")
    if not second_expected:
        reject(f"unexpected second expression in {chain}")

    if chain == "forward_guard" and not third_expected:
        reject("forward_guard is not pinned to the original destination port 3200")

    counter_index = 2 if chain == "input_guard" else 3
    drop_index = counter_index + 1
    counter = (
        expressions[counter_index].get("counter")
        if isinstance(expressions[counter_index], dict)
        else None
    )
    if (
        not isinstance(counter, dict)
        or set(counter) != {"packets", "bytes"}
        or not all(isinstance(counter[key], int) and counter[key] >= 0 for key in counter)
    ):
        reject(f"{chain} has an invalid counter expression")
    if expressions[drop_index] != {"drop": None}:
        reject(f"{chain} does not terminate in drop")


def main() -> None:
    document = json.load(sys.stdin)
    objects = document.get("nftables")
    if not isinstance(objects, list):
        reject("nftables JSON document is missing its object list")

    payloads = [entry for entry in objects if "metainfo" not in entry]
    if len(payloads) != 5 or any(not isinstance(entry, dict) or len(entry) != 1 for entry in payloads):
        reject("WABP guard must contain exactly one table, two chains, and two rules")

    table_entries = [entry["table"] for entry in payloads if "table" in entry]
    chain_entries = [entry["chain"] for entry in payloads if "chain" in entry]
    rule_entries = [entry["rule"] for entry in payloads if "rule" in entry]
    if len(table_entries) != 1 or len(chain_entries) != 2 or len(rule_entries) != 2:
        reject("WABP guard object kinds differ from the exact contract")

    table = table_entries[0]
    if table.get("family") != FAMILY or table.get("name") != TABLE:
        reject("unexpected WABP guard table identity")
    if set(table) - {"family", "name", "handle"}:
        reject("unexpected WABP guard table metadata")

    expected_chains = {
        "input_guard": {"hook": "input", "prio": -1},
        "forward_guard": {"hook": "forward", "prio": -1},
    }
    actual_chains: dict[str, dict[str, Any]] = {}
    for chain in chain_entries:
        name = chain.get("name")
        if name in actual_chains or name not in expected_chains:
            reject(f"unexpected or duplicate chain: {name!r}")
        if (
            chain.get("family") != FAMILY
            or chain.get("table") != TABLE
            or chain.get("type") != "filter"
            or chain.get("hook") != expected_chains[name]["hook"]
            or chain.get("prio") != expected_chains[name]["prio"]
            or chain.get("policy") != "accept"
            or set(chain)
            - {"family", "table", "name", "handle", "type", "hook", "prio", "policy"}
        ):
            reject(f"chain contract differs for {name}")
        actual_chains[name] = chain
    if set(actual_chains) != set(expected_chains):
        reject("required WABP guard chain is missing")

    rules_by_chain: dict[str, dict[str, Any]] = {}
    for rule in rule_entries:
        chain = rule.get("chain")
        if chain in rules_by_chain or chain not in expected_chains:
            reject(f"unexpected or duplicate rule chain: {chain!r}")
        validate_rule(rule, chain)
        rules_by_chain[chain] = rule
    if set(rules_by_chain) != set(expected_chains):
        reject("required WABP guard rule is missing")

    print("WABP account-runtime port guard validated")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, json.JSONDecodeError, KeyError, TypeError) as error:
        print(f"WABP account-runtime port guard rejected: {error}", file=sys.stderr)
        raise SystemExit(1) from error
