"""MCP ツールの inputSchema に基づく引数検証（JSON Schema のよく使う部分集合）。

サーバーから取得した定義をそのまま使うので、サーバー側で引数が増減しても追従する。
最終的な権限判定・値の検証は公式サーバーが行う。ここでは明らかな型違いを弾き、
フォームから来た文字列を適切な型へ変換するだけ。
"""
from __future__ import annotations

from typing import Any


class ArgError(ValueError):
    pass


def _coerce(name: str, value: Any, spec: dict) -> Any:
    typ = spec.get("type")
    if isinstance(typ, list):
        typ = next((t for t in typ if t != "null"), None)
    if value is None:
        return None
    if typ == "string":
        if not isinstance(value, str):
            raise ArgError(f"{name}: 文字列で指定してください")
        if "maxLength" in spec and len(value) > spec["maxLength"]:
            raise ArgError(f"{name}: {spec['maxLength']}文字以内で入力してください")
        if "minLength" in spec and len(value) < spec["minLength"]:
            raise ArgError(f"{name}: {spec['minLength']}文字以上で入力してください")
    elif typ in ("number", "integer"):
        if isinstance(value, bool):
            raise ArgError(f"{name}: 数値で指定してください")
        if isinstance(value, str):
            v = value.strip()
            if v == "":
                return None
            try:
                value = int(v) if typ == "integer" or v.lstrip("-").isdigit() else float(v)
            except ValueError as e:
                raise ArgError(f"{name}: 数値で指定してください") from e
        if not isinstance(value, (int, float)):
            raise ArgError(f"{name}: 数値で指定してください")
        if typ == "integer" and isinstance(value, float):
            if not value.is_integer():
                raise ArgError(f"{name}: 整数で指定してください")
            value = int(value)
        if "minimum" in spec and value < spec["minimum"]:
            raise ArgError(f"{name}: {spec['minimum']}以上で指定してください")
        if "maximum" in spec and value > spec["maximum"]:
            raise ArgError(f"{name}: {spec['maximum']}以下で指定してください")
    elif typ == "boolean":
        if isinstance(value, str):
            if value.lower() in ("true", "1", "on", "yes"):
                value = True
            elif value.lower() in ("false", "0", "off", "no", ""):
                value = False
            else:
                raise ArgError(f"{name}: true/false で指定してください")
        if not isinstance(value, bool):
            raise ArgError(f"{name}: true/false で指定してください")
    if "enum" in spec and value not in spec["enum"]:
        raise ArgError(f"{name}: {', '.join(map(str, spec['enum']))} のいずれかを指定してください")
    return value


def validate_arguments(tool: dict, args: dict) -> dict:
    schema = tool.get("inputSchema") or {}
    props: dict = schema.get("properties") or {}
    required = schema.get("required") or []
    if not isinstance(args, dict):
        raise ArgError("引数はオブジェクトで指定してください")
    out: dict[str, Any] = {}
    for key, value in args.items():
        if key not in props:
            if schema.get("additionalProperties") is True:
                out[key] = value
                continue
            raise ArgError(f"{key}: このツールには存在しない引数です")
        v = _coerce(key, value, props[key])
        if v is None or (isinstance(v, str) and v == "" and key not in required):
            continue  # 空欄は省略扱い（サーバーのデフォルトに任せる）
        out[key] = v
    missing = [k for k in required if k not in out or out[k] in ("", None)]
    if missing:
        raise ArgError(f"必須項目が未入力です: {', '.join(missing)}")
    return out
