from __future__ import annotations

from typing import Any


class SapperError(Exception):
    """A refusal or failure an agent can act on. `code` is stable; the message is written for people and models.

    With `approval_needed`, `approve` is the transaction to send before paying again: chainId, to, data.
    """

    def __init__(self, code: str, message: str, status: int | None = None, approve: dict[str, Any] | None = None):
        super().__init__(message)
        self.code = code
        self.status = status
        self.approve = approve
