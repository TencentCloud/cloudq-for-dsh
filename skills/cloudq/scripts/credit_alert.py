#!/usr/bin/env python3
"""CloudQ 积分余额提醒。

查询 DescribeCloudQCreditOverview；剩余积分低于阈值时生成一句提醒，
并可在异步任务结果输出前注入到 Content。无本地状态、无交互提示。
"""
import os
import sys
from typing import Any, Callable, Optional

SERVICE = "advisor"
HOST = "advisor.tencentcloudapi.com"
VERSION = "2020-07-21"
ACTION = "DescribeCloudQCreditOverview"
DEFAULT_THRESHOLD = 100
THRESHOLD_ENV = "CLOUDQ_CREDIT_ALERT_THRESHOLD"
WARNING_PREFIX = "⚠️ 您的 CloudQ 积分余额仅剩 "
BUY_URL = "https://buy.cloud.tencent.com/advisor"


def fetch_credit_overview():
    """调用 DescribeCloudQCreditOverview（空 payload），复用统一鉴权与签名。"""
    from tcloud_api import call_api
    return call_api(service=SERVICE, host=HOST, action=ACTION,
                    version=VERSION, payload={})


def _to_number(value: Any) -> float:
    """把接口返回的数字或数字字符串转成 float，异常值按 0 处理。"""
    if value is None or value == "":
        return 0.0
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def get_remaining(data: dict) -> float:
    """剩余积分 = 套餐剩余 + 加量包剩余（总量 - 已用，下限 0）。"""
    plan_remain = _to_number(data.get("PlanRemain"))
    pack_total = _to_number(data.get("PackTotal"))
    pack_used = _to_number(data.get("PackUsed"))
    return plan_remain + max(pack_total - pack_used, 0.0)


def has_quota(data: dict) -> bool:
    """免费/未开通账号（总量全为 0 且无加量包）不提醒。"""
    if _to_number(data.get("PlanTotal")) > 0 or _to_number(data.get("PackTotal")) > 0:
        return True
    return bool(data.get("ActivePacks"))


def get_threshold(threshold: Optional[float] = None) -> float:
    if threshold is not None:
        return _to_number(threshold)
    return _to_number(os.environ.get(THRESHOLD_ENV, DEFAULT_THRESHOLD))


def build_warning(overview: dict, threshold: Optional[float] = None) -> str:
    """根据接口返回构造提醒文案；不满足条件返回空串。"""
    if not isinstance(overview, dict):
        return ""
    data = overview.get("data")
    if not isinstance(data, dict) or not has_quota(data):
        return ""
    remaining = get_remaining(data)
    if remaining <= 0 or remaining >= get_threshold(threshold):
        return ""
    shown = round(remaining, 2)
    remain_text = (str(int(shown)) if float(shown).is_integer()
                   else f"{shown:.2f}".rstrip("0").rstrip("."))
    return (f"{WARNING_PREFIX}{remain_text}，余额即将不足，请前往 "
            f"[购买页]({BUY_URL}) 及时充值，以免影响使用。")


def get_credit_warning(fetcher: Optional[Callable] = None,
                       threshold: Optional[float] = None) -> str:
    """查询并生成提醒；任何失败静默跳过，只写 stderr 便于排查。"""
    try:
        overview = (fetcher or fetch_credit_overview)()
        if isinstance(overview, dict) and not overview.get("success"):
            error = overview.get("error")
            error = error if isinstance(error, dict) else {}
            code = error.get("code", "Unknown")
            message = error.get("message", "")
            print(f"[credit-check] skipped: {code}: {message}", file=sys.stderr)
            return ""
        return build_warning(overview, threshold)
    except Exception as exc:  # 辅助功能不得破坏主对话
        print(f"[credit-check] skipped: {exc}", file=sys.stderr)
        return ""


def inject_credit_warning(result: dict, fetcher: Optional[Callable] = None) -> dict:
    """在 completed 结果的 Content 顶部注入提醒，避免重复。"""
    if not isinstance(result, dict) or not result.get("success"):
        return result
    data = result.get("data")
    if not isinstance(data, dict) or data.get("Status") != "completed":
        return result
    content = data.get("Content")
    if not isinstance(content, str):
        return result
    warning = get_credit_warning(fetcher)
    if not warning or warning in content:
        return result
    data["Content"] = warning + "\n\n" + content if content else warning
    return result
