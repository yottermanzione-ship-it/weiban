// Existing media unit suites exercise selection with an eligible chat. Real SQL and budgets are tested separately.
export const eligibleStickerReader = {
  async query(sql: string) {
    return {
      rows: sql.includes('sticker_defaults')
        ? [
            {
              enabled: null,
              frequency: null,
              local_frequency: null,
              previous: null,
              conversation_id: 'conversation',
              content_scope: 'normal',
            },
          ]
        : Array.from({ length: 3 }, (_, i) => ({
            client_msg_id: `proactive:past-${i}:0`,
            content_type: 'text',
          })),
    };
  },
};
