from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "20261214_0014"
down_revision = "20261122_0013"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("cards") as batch:
        batch.add_column(sa.Column("part_of_speech", sa.String(length=32), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("cards") as batch:
        batch.drop_column("part_of_speech")
