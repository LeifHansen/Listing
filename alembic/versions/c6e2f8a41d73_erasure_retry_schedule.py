"""erasure queue retry schedule: next_attempt_at

When a failed photo purge (`media_purges`) or a failed eBay account-deletion
notice (`ebay_deletion_notices`) is next tried. A row that failed used to be
re-read first on every pass, so a few hundred that never succeed filled
every page and the erasures behind them were never attempted. It now waits
-- fifteen minutes, doubling, never more than a day -- and the queue is read
least-tried first.

Nullable with no default on both: NULL means "now", which is every existing
row on the day this applies. Mirrors the two ALTERs in db._MIGRATIONS.

Revision ID: c6e2f8a41d73
Revises: e8c3a91f4b27
Create Date: 2026-12-20 23:30:00.000000
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = 'c6e2f8a41d73'
down_revision = 'e8c3a91f4b27'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('media_purges',
                  sa.Column('next_attempt_at', sa.DateTime(timezone=True),
                            nullable=True))
    op.add_column('ebay_deletion_notices',
                  sa.Column('next_attempt_at', sa.DateTime(timezone=True),
                            nullable=True))


def downgrade() -> None:
    with op.batch_alter_table('ebay_deletion_notices') as batch:
        batch.drop_column('next_attempt_at')
    with op.batch_alter_table('media_purges') as batch:
        batch.drop_column('next_attempt_at')
