use anchor_lang::prelude::*;

#[event]
pub struct SwapOpened {
    pub policy: Pubkey,
    pub source_id: [u8; 32],
    pub timestamp_ms: u64,
    pub family: u16,
    pub template_version: u32,
    pub variant: u8,
    pub in_mint: Pubkey,
    pub out_mint: Pubkey,
    pub in_amount: u64,
    pub min_out: u64,
}

#[event]
pub struct SwapClosed {
    pub policy: Pubkey,
    pub in_amount: u64,
    pub in_returned: u64,
    pub out_received: u64,
    pub min_out: u64,
}
