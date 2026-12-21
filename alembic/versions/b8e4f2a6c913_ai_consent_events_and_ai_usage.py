"""ai_consent_events and ai_usage tables

ai_consent_events: one row per answer a seller gave about AI processing
(grant or revoke), with the version and recipients they were shown, the
platform and build that asked, and when. Append-only; the latest row per
account is its current state.

ai_usage: AI work counted per (scope, period, kind). Scope "app" is the
whole app's provider bill for a month, in units and millionths of a dollar
(the AI monthly budget); scope "u:<user id>" is one seller's work per day by
cost class (the daily quota).

Both are new tables, so existing databases get them from create_all at boot
and nothing is added to db._MIGRATIONS.

Revision ID: b8e4f2a6c913
Revises: e5a1c9d3b7f2
Create Date: 2026-12-21 09:00:00.000000
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = 'b8e4f2a6c913'
down_revision = 'e5a1c9d3b7f2'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table('ai_consent_events',
    sa.Column('id', sa.String(length=32), nullable=False),
    sa.Column('user_id', sa.String(length=64), nullable=False),
    sa.Column('action', sa.String(length=8), nullable=False),
    sa.Column('version', sa.String(length=40), nullable=False),
    sa.Column('policy_rev', sa.String(length=16), nullable=False),
    sa.Column('recipients', sa.JSON(), nullable=False),
    sa.Column('platform', sa.String(length=16), nullable=False),
    sa.Column('build', sa.String(length=40), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_index('ix_ai_consent_events_user_created', 'ai_consent_events',
                    ['user_id', 'created_at'], unique=False)
    op.create_table('ai_usage',
    sa.Column('scope', sa.String(length=80), nullable=False),
    sa.Column('period', sa.String(length=10), nullable=False),
    sa.Column('kind', sa.String(length=24), nullable=False),
    sa.Column('units', sa.Integer(), nullable=False),
    sa.Column('micros', sa.BigInteger(), nullable=False),
    sa.Column('updated_at', sa.DateTime(timezone=True), nullable=False),
    sa.PrimaryKeyConstraint('scope', 'period', 'kind')
    )


def downgrade() -> None:
    op.drop_table('ai_usage')
    op.drop_index('ix_ai_consent_events_user_created',
                  table_name='ai_consent_events')
    op.drop_table('ai_consent_events')
