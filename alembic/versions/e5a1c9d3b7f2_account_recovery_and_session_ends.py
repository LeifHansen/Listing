"""password_resets and spent_tickets tables, users.revoked_sids

Password recovery by emailed link: one row per link, holding only the
SHA-256 of the token the link carries, its expiry and when it was spent.
Counted per account, which caps how many links a stranger can have sent to
anyone's inbox.

users.revoked_sids: the sessions an account logged out of, as [sid, until]
pairs, read with the row every authenticated request already reads. NULL
means none. Existing databases also get it from db._MIGRATIONS.

spent_tickets: the single-use tickets (a connect link) already used, each
kept until it would have expired anyway. A random id and a time; no account.

Revision ID: e5a1c9d3b7f2
Revises: e5c1a9d3f720
Create Date: 2026-12-20 12:00:00.000000
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = 'e5a1c9d3b7f2'
down_revision = 'e5c1a9d3f720'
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
    op.add_column('users', sa.Column('revoked_sids', sa.JSON(), nullable=True))
    op.create_table('spent_tickets',
    sa.Column('jti', sa.String(length=64), nullable=False),
    sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
    sa.PrimaryKeyConstraint('jti')
    )
    op.create_index(op.f('ix_spent_tickets_expires_at'), 'spent_tickets',
                    ['expires_at'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_spent_tickets_expires_at'),
                  table_name='spent_tickets')
    op.drop_table('spent_tickets')
    op.drop_column('users', 'revoked_sids')
    op.drop_index(op.f('ix_password_resets_user_id'),
                  table_name='password_resets')
    op.drop_index(op.f('ix_password_resets_token_hash'),
                  table_name='password_resets')
    op.drop_table('password_resets')
