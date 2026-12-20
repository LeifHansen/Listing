"""password_resets table

Password recovery by emailed link: one row per link, holding only the
SHA-256 of the token the link carries, its expiry and when it was spent.
Counted per account, which caps how many links a stranger can have sent to
anyone's inbox.

Revision ID: e5a1c9d3b7f2
Revises: d7f2b9a4c815
Create Date: 2026-12-20 12:00:00.000000
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = 'e5a1c9d3b7f2'
down_revision = 'd7f2b9a4c815'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table('password_resets',
    sa.Column('id', sa.String(length=32), nullable=False),
    sa.Column('user_id', sa.String(length=64), nullable=False),
    sa.Column('token_hash', sa.String(length=64), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
    sa.Column('used_at', sa.DateTime(timezone=True), nullable=True),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_index(op.f('ix_password_resets_token_hash'), 'password_resets',
                    ['token_hash'], unique=True)
    op.create_index(op.f('ix_password_resets_user_id'), 'password_resets',
                    ['user_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_password_resets_user_id'),
                  table_name='password_resets')
    op.drop_index(op.f('ix_password_resets_token_hash'),
                  table_name='password_resets')
    op.drop_table('password_resets')
