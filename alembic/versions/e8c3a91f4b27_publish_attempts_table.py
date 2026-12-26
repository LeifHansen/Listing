"""publish_attempts: every create sent to a marketplace, and its answer

A create is written down before it is sent and settled by what came back
(confirmed, failed, or unknown when the answer was lost), so a publish
whose answer never arrived is looked for on the marketplace before
anything is sent again. The partial unique index keeps at most one open
(pending or unknown) create per listing per marketplace, across processes
and restarts.

A new table; nothing existing changes.

Revision ID: e8c3a91f4b27
Revises: b5d11426db34
Create Date: 2026-12-21 01:00:00.000000
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = 'e8c3a91f4b27'
down_revision = 'b5d11426db34'
branch_labels = None
depends_on = None

_OPEN = "state IN ('pending', 'unknown')"


def upgrade() -> None:
    op.create_table(
        'publish_attempts',
        sa.Column('id', sa.String(length=32), nullable=False),
        sa.Column('listing_id', sa.String(length=64), nullable=False),
        sa.Column('user_id', sa.String(length=64), nullable=True),
        sa.Column('marketplace', sa.String(length=16), nullable=False),
        sa.Column('operation', sa.String(length=16), nullable=False),
        sa.Column('client_key', sa.String(length=64), nullable=False),
        sa.Column('remote_key', sa.String(length=64), nullable=False),
        sa.Column('state', sa.String(length=16), nullable=False),
        sa.Column('remote_id', sa.String(length=64), nullable=False),
        sa.Column('result', sa.JSON(), nullable=True),
        sa.Column('error', sa.String(length=300), nullable=False),
        sa.Column('started_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('listing_id', 'marketplace', 'client_key',
                            name='uq_publish_attempts_key'))
    op.create_index(op.f('ix_publish_attempts_listing_id'), 'publish_attempts',
                    ['listing_id'], unique=False)
    op.create_index(op.f('ix_publish_attempts_user_id'), 'publish_attempts',
                    ['user_id'], unique=False)
    op.create_index('ux_publish_attempts_open', 'publish_attempts',
                    ['listing_id', 'marketplace'], unique=True,
                    postgresql_where=sa.text(_OPEN),
                    sqlite_where=sa.text(_OPEN))


def downgrade() -> None:
    op.drop_index('ux_publish_attempts_open', table_name='publish_attempts')
    op.drop_index(op.f('ix_publish_attempts_user_id'), table_name='publish_attempts')
    op.drop_index(op.f('ix_publish_attempts_listing_id'),
                  table_name='publish_attempts')
    op.drop_table('publish_attempts')
