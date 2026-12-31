"""ebay_accounts.granted_scopes: the OAuth scopes each connection asked for

eBay's token answer names no scopes, grants the list asked for whole or not
at all, and a refresh keeps exactly what was first granted. So what the
connect flow asked for is the record of what a connection's tokens can do.
The move off eBay's Trading API (PB-13) needs it: the newer APIs' calls take
scopes that connections made before then never asked for.

Nullable with no default: NULL means a connection made before this was
recorded, which is every existing row on the day this applies, and which
asked for none of the newer scopes. Mirrors the ALTER in db._MIGRATIONS.

Revision ID: a3d6f1c8e902
Revises: c6e2f8a41d73
Create Date: 2026-12-22 19:45:00.000000
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = 'a3d6f1c8e902'
down_revision = 'c6e2f8a41d73'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('ebay_accounts',
                  sa.Column('granted_scopes', sa.JSON(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table('ebay_accounts') as batch:
        batch.drop_column('granted_scopes')
