"""Echoes `ctx.disclaimer_url` of `schedule` (through the analysis config) and of `run`."""

from collections.abc import Iterator

from pydantic import BaseModel

import scantor


class AnalysisConfig(scantor.Config):
    scheduled: str = ""


class Result(BaseModel):
    scheduled: str
    run: str


def disclaimer(ctx: scantor.Context) -> str:
    return "none" if ctx.disclaimer_url is None else ctx.disclaimer_url


def schedule(ctx: scantor.Context, scan_config: scantor.Empty, task_config: scantor.Empty) -> Iterator[AnalysisConfig]:
    yield AnalysisConfig(scheduled=disclaimer(ctx))


def run(ctx: scantor.Context, analysis_config: AnalysisConfig, task_config: scantor.Empty) -> Result:
    return Result(scheduled=analysis_config.scheduled, run=disclaimer(ctx))


task = scantor.Task(analysis_config=AnalysisConfig, result=Result, schedule=schedule, run=run)
