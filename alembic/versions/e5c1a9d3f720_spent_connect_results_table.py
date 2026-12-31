"""spent_connect_results table

A marketplace sign-in started from the app now runs in the system browser and
comes back to the app as a signed, five-minute note in a link
(services/connect_result). The app redeems the note once; this table holds
the ids of the notes already redeemed, which is what makes a second
redemption fail even after a restart. It holds nothing else -- no account id,
no marketplace -- and each redemption clears rows whose note has expired.

Revision ID: e5c1a9d3f720
Revises: d7f2b9a4c815
Create Date: 2026-12-20 21:30:00.000000
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = 'e5c1a9d3f720'
down_revision = 'd7f2b9a4c815'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table('spent_connect_results',
    sa.Column('jti', sa.String(length=64), nullable=False),
    sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
    sa.PrimaryKeyConstraint('jti')
    )


def downgrade() -> None:
    op.drop_table('spent_connect_results')
