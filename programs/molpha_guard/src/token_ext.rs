//! Token-2022 mints: allow only extensions that cannot change what a transfer moves or who can
//! move vault funds. A transfer fee or hook, a permanent delegate, or a scaled UI amount would
//! break the in/out accounting or the price the source checks.

use anchor_lang::prelude::*;

use crate::errors::GuardError;

const BASE_MINT_LEN: usize = 82;
/// Mint data is padded to the token-account length before the account-type byte.
const ACCOUNT_TYPE_OFFSET: usize = 165;
const ACCOUNT_TYPE_MINT: u8 = 1;

/// MintCloseAuthority, DefaultAccountState, MetadataPointer, TokenMetadata, GroupPointer,
/// TokenGroup, GroupMemberPointer, TokenGroupMember.
const ALLOWED: [u16; 8] = [3, 6, 18, 19, 20, 21, 22, 23];

pub fn check_mint(mint: &AccountInfo) -> Result<()> {
    let data = mint.try_borrow_data()?;
    if data.len() <= BASE_MINT_LEN {
        return Ok(());
    }
    require!(
        data.len() > ACCOUNT_TYPE_OFFSET && data[ACCOUNT_TYPE_OFFSET] == ACCOUNT_TYPE_MINT,
        GuardError::UnsupportedMint
    );
    let mut i = ACCOUNT_TYPE_OFFSET + 1;
    while i + 4 <= data.len() {
        let kind = u16::from_le_bytes([data[i], data[i + 1]]);
        let len = usize::from(u16::from_le_bytes([data[i + 2], data[i + 3]]));
        if kind == 0 {
            break; // uninitialized tail
        }
        require!(ALLOWED.contains(&kind), GuardError::UnsupportedMint);
        i += 4 + len;
    }
    Ok(())
}
