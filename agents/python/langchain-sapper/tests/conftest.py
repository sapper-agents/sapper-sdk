import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parents[2] / "sapper-agents" / "tests"))

VECTORS = json.loads((Path(__file__).parents[3] / "test-vectors.json").read_text())


@pytest.fixture
def vectors():
    return VECTORS
