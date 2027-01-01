-- NULL 为升级前的消息，按原免费来源表核对。新消息与正文同一事务写入。
ALTER TABLE chat.messages ADD COLUMN free_chat_only boolean;
