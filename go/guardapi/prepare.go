package guardapi

import (
	"context"
	"errors"
	"net/http"

	"golang.org/x/crypto/sha3"

	"github.com/molpha/molpha-guard/go/guardcheck"
)

// Token programs whose mints a check may name.
var (
	tokenProgram     = guardcheck.MustPubkey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")
	token2022Program = guardcheck.MustPubkey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb")
)

// DefaultAdvisoryQuorum is the signatures an advisory check asks for when the caller names none.
const DefaultAdvisoryQuorum = 3

// Request is a swap to check. Policy names a Guard policy; without one, Advisory is the single check
// entry to use (no vault, limits from the request).
type Request struct {
	Policy   *guardcheck.Pubkey
	Advisory *guardcheck.CheckEntry
	InMint   guardcheck.Pubkey
	OutMint  guardcheck.Pubkey
	InAmount uint64
	MinOut   uint64
	// Family narrows the choice to one family.
	Family *uint16
	// SignaturesRequired is the round's quorum; 0 means the policy's min_signatures (advisory: 3).
	SignaturesRequired uint8
}

// Prepared is a check ready to run as a round.
type Prepared struct {
	Choice   guardcheck.Choice
	Rendered guardcheck.Rendered
	Curated  *guardcheck.Curated
	Quorum   uint8
	// Named is the request with its mints as the source names them (after a devnet alias).
	Named    guardcheck.Request
	Decimals guardcheck.Decimals
	Policy   *guardcheck.Policy
	// Accounts are the Guard accounts guarded_open takes for this check, so a client builds it without
	// reading Guard state.
	Accounts OpenAccounts
}

// OpenAccounts are guarded_open's accounts that depend on the check: the template, the hint the
// render used, the aliases of aliased mints, and each mint's token program.
type OpenAccounts struct {
	Template        guardcheck.Pubkey
	Hint            *guardcheck.Pubkey
	InAlias         *guardcheck.Pubkey
	OutAlias        *guardcheck.Pubkey
	InTokenProgram  guardcheck.Pubkey
	OutTokenProgram guardcheck.Pubkey
}

// Preparer prepares checks against one Guard program, rendering only the enabled curated templates.
type Preparer struct {
	program guardcheck.Pubkey
	reader  *Reader
	enabled guardcheck.CuratedSet
}

// NewPreparer returns a preparer for the Guard program at program.
func NewPreparer(program guardcheck.Pubkey, reader *Reader, enabled guardcheck.CuratedSet) *Preparer {
	return &Preparer{program: program, reader: reader, enabled: enabled}
}

// Program is the Guard program the preparer reads.
func (s *Preparer) Program() guardcheck.Pubkey { return s.program }

// Enabled is the curated templates the preparer renders.
func (s *Preparer) Enabled() guardcheck.CuratedSet { return s.enabled }

func (s *Preparer) get(ctx context.Context, keys []guardcheck.Pubkey) (map[guardcheck.Pubkey]*Account, *Error) {
	accs, err := s.reader.Get(ctx, keys)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return nil, fail(statusCanceled, "canceled", "request canceled")
		}
		return nil, unavailable("chain_unavailable", "1", "the chain is not readable now, retry shortly")
	}
	return accs, nil
}

func (s *Preparer) owned(a *Account) bool { return a != nil && a.Owner == s.program }

// Prepare reads, chooses and renders the check for req. It applies the rules the program applies in
// guarded_open, so a check the program would refuse is refused here before anything is spent, and it
// renders only a template that is in the enabled curated set, the only sources Molpha's key goes into.
func (s *Preparer) Prepare(ctx context.Context, req Request) (*Prepared, *Error) {
	if req.InMint == req.OutMint {
		return nil, fail(http.StatusBadRequest, "same_mint", "inMint and outMint are the same")
	}
	if req.InAmount == 0 || req.MinOut == 0 {
		return nil, fail(http.StatusBadRequest, "zero_amount", "inAmount and minOut must be positive")
	}
	if (req.Policy == nil) == (req.Advisory == nil) {
		return nil, fail(http.StatusBadRequest, "bad_request", "name a policy, or a family, version and params for an advisory check")
	}

	// 1. The config, the policy, both mints and their aliases.
	config := guardcheck.ConfigPDA(s.program)
	inAlias, outAlias := guardcheck.AliasPDA(s.program, req.InMint), guardcheck.AliasPDA(s.program, req.OutMint)
	keys := []guardcheck.Pubkey{config, req.InMint, req.OutMint, inAlias, outAlias}
	if req.Policy != nil {
		keys = append(keys, *req.Policy)
	}
	accs, fe := s.get(ctx, keys)
	if fe != nil {
		return nil, fe
	}
	if a := accs[config]; s.owned(a) {
		if c, err := guardcheck.DecodeConfig(a.Data); err == nil && c.Paused {
			return nil, fail(http.StatusConflict, "guard_paused", "Guard is paused")
		}
	} else {
		return nil, fail(http.StatusNotFound, "guard_not_found", "no Guard program is initialized at %s", s.program)
	}

	var policy *guardcheck.Policy
	var entries []guardcheck.CheckEntry
	quorum := req.SignaturesRequired
	if req.Policy != nil {
		a := accs[*req.Policy]
		if !s.owned(a) {
			return nil, fail(http.StatusNotFound, "policy_not_found", "no Guard policy at %s", *req.Policy)
		}
		p, err := guardcheck.DecodePolicy(a.Data)
		if err != nil {
			return nil, fail(http.StatusNotFound, "policy_not_found", "%s is not a Guard policy: %v", *req.Policy, err)
		}
		if guardcheck.PolicyPDA(s.program, p.Owner, p.ID) != *req.Policy {
			return nil, fail(http.StatusNotFound, "policy_not_found", "%s is not at its policy address", *req.Policy)
		}
		if p.Paused {
			return nil, fail(http.StatusConflict, "policy_paused", "the policy is paused")
		}
		policy, entries = &p, p.Checks
		if quorum == 0 {
			quorum = p.MinSignatures
		}
		if quorum < p.MinSignatures {
			return nil, fail(http.StatusBadRequest, "quorum_below_policy",
				"signaturesRequired %d is below the policy's min_signatures %d: the program would refuse the attestation", quorum, p.MinSignatures)
		}
	} else {
		if req.Advisory.Family == 0 || req.Advisory.Params[0] >= 10_000 {
			return nil, fail(http.StatusBadRequest, "bad_request", "family must be nonzero and params[0] (max_deviation_bps) below 10000")
		}
		entries = []guardcheck.CheckEntry{*req.Advisory}
		if quorum == 0 {
			quorum = DefaultAdvisoryQuorum
		}
	}

	decimals := guardcheck.Decimals{}
	for i, m := range []guardcheck.Pubkey{req.InMint, req.OutMint} {
		d, fe := mintDecimals(m, accs[m])
		if fe != nil {
			return nil, fe
		}
		if i == 0 {
			decimals.In = d
		} else {
			decimals.Out = d
		}
	}
	// Read now: accs is reused for the second batch below.
	inTokenProgram, outTokenProgram := accs[req.InMint].Owner, accs[req.OutMint].Owner
	named := guardcheck.Request{InMint: s.alias(req.InMint, accs[inAlias]), OutMint: s.alias(req.OutMint, accs[outAlias]),
		InAmount: req.InAmount, MinOut: req.MinOut}
	if named.InMint == named.OutMint {
		return nil, fail(http.StatusBadRequest, "same_mint", "both mints render as %s", named.InMint)
	}

	// 2. Every template the entries could use and every hint for either mint.
	cand := guardcheck.Candidates(s.program, entries, named, req.Family)
	keys = keys[:0]
	for _, k := range cand.Templates {
		keys = append(keys, k)
	}
	for _, k := range cand.Hints {
		keys = append(keys, k)
	}
	if len(keys) == 0 {
		if req.Family != nil {
			return nil, fail(http.StatusUnprocessableEntity, "no_applicable_check", "the policy has no check entry for family %d", *req.Family)
		}
		return nil, fail(http.StatusUnprocessableEntity, "no_applicable_check", "the policy has no check entries")
	}
	accs, fe = s.get(ctx, keys)
	if fe != nil {
		return nil, fe
	}
	f := guardcheck.Fetched{Templates: map[guardcheck.TemplateKey]guardcheck.Template{}, Hints: map[guardcheck.HintKey]guardcheck.Hint{}}
	bodies := map[guardcheck.TemplateKey][32]byte{}
	for k, addr := range cand.Templates {
		a := accs[addr]
		if !s.owned(a) {
			continue
		}
		ta, err := guardcheck.DecodeTemplateAccount(a.Data)
		if err != nil || !ta.Finalized || ta.Family != k.Family || ta.Version != k.Version || ta.Variant != k.Variant {
			continue
		}
		t, err := ta.Decode()
		if err != nil {
			continue
		}
		s.reader.KeepFinal(addr, a)
		f.Templates[k] = t
		bodies[k] = keccak(ta.Body)
	}
	for k, addr := range cand.Hints {
		a := accs[addr]
		if !s.owned(a) {
			continue
		}
		h, err := guardcheck.DecodeHint(a.Data)
		if err != nil || h.Family != k.Family || h.Hint.Subject != k.Mint {
			continue
		}
		f.Hints[k] = h.Hint
	}

	choice, err := guardcheck.Choose(entries, named, f, req.Family)
	if err != nil {
		return nil, fail(http.StatusUnprocessableEntity, "no_applicable_check", "%v", err)
	}
	rendered, err := guardcheck.RenderChoice(choice, named, decimals)
	if err != nil {
		return nil, fail(http.StatusUnprocessableEntity, "render_failed", "%v", err)
	}

	// 3. Molpha's key goes only into a rendering of an enabled curated template: the template on chain
	// must be one of them byte for byte, and the rendering must match it with its pinned values.
	k := choice.Key
	var curated *guardcheck.Curated
	for _, c := range s.enabled {
		if c.Keccak == bodies[k] {
			curated = c
			break
		}
	}
	if curated == nil {
		return nil, fail(http.StatusUnprocessableEntity, "template_not_enabled",
			"the check's template (family %d, version %d, variant %d) is not one this API fills its key into", k.Family, k.Version, k.Variant)
	}
	if curated.Family != k.Family || curated.Version != k.Version || curated.Variant != k.Variant {
		return nil, fail(http.StatusInternalServerError, "render_mismatch",
			"the template at family %d version %d variant %d has the body of curated %s", k.Family, k.Version, k.Variant, curated.Name)
	}
	if _, ok := curated.Match(rendered.Canonical); !ok {
		if _, ok := guardcheck.Match(curated.Template, rendered.Canonical); ok {
			return nil, fail(http.StatusUnprocessableEntity, "template_not_enabled",
				"the curator's hint sets a value %s does not allow", curated.Name)
		}
		return nil, fail(http.StatusInternalServerError, "render_mismatch", "the rendered check does not match its own template %s", curated.Name)
	}
	open := OpenAccounts{
		Template:        guardcheck.TemplatePDA(s.program, k.Family, k.Version, k.Variant),
		InTokenProgram:  inTokenProgram,
		OutTokenProgram: outTokenProgram,
	}
	if choice.Hint != nil {
		h := guardcheck.HintPDA(s.program, k.Family, choice.Hint.Subject)
		open.Hint = &h
	}
	// An alias account is passed only when it renames the mint: the program renders whatever it is given.
	if named.InMint != req.InMint {
		open.InAlias = &inAlias
	}
	if named.OutMint != req.OutMint {
		open.OutAlias = &outAlias
	}
	return &Prepared{Choice: choice, Rendered: rendered, Curated: curated, Quorum: quorum, Named: named, Decimals: decimals,
		Policy: policy, Accounts: open}, nil
}

// alias is the mint a devnet test mint renders as, or mint itself.
func (s *Preparer) alias(mint guardcheck.Pubkey, a *Account) guardcheck.Pubkey {
	if !s.owned(a) {
		return mint
	}
	al, err := guardcheck.DecodeMintAlias(a.Data)
	if err != nil || al.Mint != mint {
		return mint
	}
	return al.Real
}

// mintDecimals reads an SPL or Token-2022 mint's decimals.
func mintDecimals(m guardcheck.Pubkey, a *Account) (uint8, *Error) {
	if a == nil {
		return 0, fail(http.StatusUnprocessableEntity, "mint_not_found", "no mint at %s", m)
	}
	if (a.Owner != tokenProgram && a.Owner != token2022Program) || len(a.Data) < 82 || a.Data[45] != 1 {
		return 0, fail(http.StatusUnprocessableEntity, "mint_not_found", "%s is not an initialized token mint", m)
	}
	return a.Data[44], nil
}

func keccak(b []byte) [32]byte {
	h := sha3.NewLegacyKeccak256()
	h.Write(b)
	var out [32]byte
	h.Sum(out[:0])
	return out
}
