"""listings.rev: the listing's revision; session_owners

Every write that changes a listing row now moves an integer revision by
one, so a save, a publish or a locked write can say "only if nobody has
written since the copy I hold" and be refused with the current copy when
somebody has. updated_at cannot carry that: the store sync dates a row by
its eBay start time on purpose.

Nullable, and existing rows start at 0: the app reads a missing revision
as 0 and moves it to 1 on the row's next write.

session_owners records who an upload's session id belongs to before its
first listing row exists, so the owner check has something to read in
that window. A new table; nothing existing changes.

Revision ID: b5d11426db34
Revises: d7f2b9a4c815
Create Date: 2026-12-20 21:30:00.000000
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = 'b5d11426db34'
down_revision = 'd7f2b9a4c815'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('listings',
                  sa.Column('rev', sa.Integer(), nullable=True,
                            server_default=sa.text('0')))
    op.create_table(
        'session_owners',
        sa.Column('session_id', sa.String(length=64), nullable=False),
        sa.Column('user_id', sa.String(length=64), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint('session_id'))
    op.create_index(op.f('ix_session_owners_user_id'), 'session_owners',
                    ['user_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_session_owners_user_id'), table_name='session_owners')
    op.drop_table('session_owners')
    op.drop_column('listings', 'rev')
