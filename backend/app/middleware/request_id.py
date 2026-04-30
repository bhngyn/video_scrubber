"""Request-id middleware: each HTTP request gets a UUID bound into structlog
context for the duration of the request. Logs in any handler pick it up
automatically.
"""
from __future__ import annotations

import uuid

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import Response

from video_explorer_common.log import bind_contextvars, clear_contextvars


class RequestIdMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next) -> Response:
        request_id = request.headers.get("x-request-id") or uuid.uuid4().hex[:12]
        clear_contextvars()
        bind_contextvars(request_id=request_id, path=request.url.path, method=request.method)
        try:
            response: Response = await call_next(request)
        finally:
            clear_contextvars()
        response.headers["x-request-id"] = request_id
        return response
