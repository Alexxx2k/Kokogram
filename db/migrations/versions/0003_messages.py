import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0003_messages"
down_revision = "0002_chats"
branch_labels = None
depends_on = None
(sa.Column("entities", postgresql.JSONB(), nullable=True),)


def upgrade() -> None:
    op.create_table(
        "messages",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("chat_id", sa.Uuid(), nullable=False),
        sa.Column("sender_id", sa.Uuid(), nullable=False),
        sa.Column("reply_to_id", sa.Uuid(), nullable=True),
        sa.Column("is_reply", sa.Boolean(), nullable=False),
        sa.Column("text", sa.String(2000), nullable=True),
        sa.Column("entities", sa.JSON(), nullable=True),  # jsonb в PG
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("edited_at", sa.DateTime(timezone=True), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_messages"),
        sa.ForeignKeyConstraint(
            ["chat_id"], ["chats.id"], name="fk_messages_chat_id_chats", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["sender_id"], ["users.id"], name="fk_messages_sender_id_users"),
        sa.UniqueConstraint("id", "chat_id", name="uq_messages_id_chat_id"),
        sa.CheckConstraint("reply_to_id IS NULL OR is_reply", name="ck_messages_reply_flag"),
    )

    op.execute(
        "ALTER TABLE messages ADD CONSTRAINT fk_messages_reply_to "
        "FOREIGN KEY (reply_to_id, chat_id) REFERENCES messages (id, chat_id) "
        "ON DELETE SET NULL (reply_to_id)"
    )

    op.create_index("ix_messages_chat_id_created_at", "messages", ["chat_id", "created_at"])

    op.create_table(
        "attachments",
        sa.Column("message_id", sa.Uuid(), nullable=False),
        sa.Column("kind", sa.String(4), nullable=False),
        sa.Column("storage_key", sa.String(255), nullable=True),
        sa.Column("preview_key", sa.String(255), nullable=True),
        sa.Column("url", sa.String(1024), nullable=True),
        sa.Column("file_name", sa.String(255), nullable=True),
        sa.Column("mime_type", sa.String(255), nullable=True),
        sa.Column("size_bytes", sa.BigInteger(), nullable=True),
        sa.PrimaryKeyConstraint("message_id", name="pk_attachments"),
        sa.ForeignKeyConstraint(
            ["message_id"],
            ["messages.id"],
            name="fk_attachments_message_id_messages",
            ondelete="CASCADE",
        ),
        sa.CheckConstraint("kind IN ('file', 'gif')", name="ck_attachments_kind"),
        sa.CheckConstraint(
            "(kind = 'file' AND storage_key IS NOT NULL) OR (kind = 'gif' AND url IS NOT NULL)",
            name="ck_attachments_source",
        ),
        sa.CheckConstraint(
            "size_bytes IS NULL OR size_bytes <= 52428800",
            name="ck_attachments_size_limit",
        ),
    )

    op.create_table(
        "message_hidden",
        sa.Column("message_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("hidden_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("message_id", "user_id", name="pk_message_hidden"),
        sa.ForeignKeyConstraint(
            ["message_id"],
            ["messages.id"],
            name="fk_message_hidden_message_id_messages",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name="fk_message_hidden_user_id_users",
            ondelete="CASCADE",
        ),
    )


def downgrade() -> None:
    op.drop_table("message_hidden")
    op.drop_table("attachments")
    op.drop_index("ix_messages_chat_id_created_at", table_name="messages")
    op.drop_table("messages")
