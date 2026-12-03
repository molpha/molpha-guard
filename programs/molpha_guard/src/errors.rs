use anchor_lang::prelude::*;

#[error_code]
pub enum GuardError {
    #[msg("Guard is paused")]
    GuardPaused,
    #[msg("Policy is paused")]
    PolicyPaused,
    #[msg("Policy parameters out of range")]
    BadPolicy,
    #[msg("Template is malformed or does not match its account")]
    BadTemplate,
    #[msg("Template is already published")]
    TemplateFinalized,
    #[msg("Template is not published")]
    TemplateNotFinalized,
    #[msg("Write past the end of the template")]
    TemplateOverflow,
    #[msg("Template bytes do not hash to the expected value")]
    TemplateHash,
    #[msg("In and out mint are the same")]
    SameMint,
    #[msg("Hint is malformed or belongs to another family")]
    BadHint,
    #[msg("Mint decimals above 9")]
    Decimals,
    #[msg("Mint has a Token-2022 extension Guard does not support")]
    UnsupportedMint,
    #[msg("Alias does not match the mint")]
    BadAlias,
    #[msg("Daily swap limit reached")]
    DailyLimit,
    #[msg("Registry is not the canonical live Molpha registry")]
    InvalidRegistry,
    #[msg("Attestation signature does not verify")]
    InvalidAttestation,
    #[msg("Attestation answers a different request")]
    WrongSource,
    #[msg("Too few node signatures")]
    BelowMinSignatures,
    #[msg("The check did not pass")]
    CheckBlocked,
    #[msg("Attestation is too old")]
    AttestationStale,
    #[msg("Attestation is dated in the future")]
    TimestampInFuture,
    #[msg("Attestation already used")]
    AttestationReplayed,
    #[msg("Transaction must hold exactly one guarded_open and one later guarded_close for this policy")]
    BadBracket,
    #[msg("No open swap")]
    NotOpen,
    #[msg("A swap is already open")]
    AlreadyOpen,
    #[msg("Account does not match the open swap")]
    OpenMismatch,
    #[msg("Swap returned less than min_out")]
    ShortOutput,
    #[msg("Amount must be positive")]
    ZeroAmount,
    #[msg("The template is not one of the policy's check entries")]
    TemplateNotInPolicy,
    #[msg("The template does not apply to this request with the supplied hint")]
    NotApplicable,
}
