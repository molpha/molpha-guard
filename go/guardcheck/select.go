package guardcheck

import (
	"errors"
	"fmt"
	"strings"
)

// MaxVariants is how many variants of a family Candidates looks for (0..MaxVariants-1).
const MaxVariants = 8

// MaxEntries is the most check entries a policy holds.
const MaxEntries = 4

// CheckEntry is one entry of a policy's check plan, in the owner's preference order.
type CheckEntry struct {
	Family          uint16
	TemplateVersion uint32
	Params          Params
}

// TemplateKey names a template account.
type TemplateKey struct {
	Family  uint16
	Version uint32
	Variant uint8
}

// HintKey names a hint account.
type HintKey struct {
	Family uint16
	Mint   Pubkey
}

// Accounts are what a caller fetches to choose a check: every template the entries could use and
// every hint for either mint, with their addresses.
type Accounts struct {
	Templates map[TemplateKey]Pubkey
	Hints     map[HintKey]Pubkey
}

// Candidates lists the accounts to fetch for a request (mints as rendered). A family given narrows
// the entries to it.
func Candidates(program Pubkey, entries []CheckEntry, r Request, family *uint16) Accounts {
	a := Accounts{Templates: map[TemplateKey]Pubkey{}, Hints: map[HintKey]Pubkey{}}
	for _, e := range entries {
		if family != nil && e.Family != *family {
			continue
		}
		for v := range MaxVariants {
			k := TemplateKey{e.Family, e.TemplateVersion, uint8(v)}
			a.Templates[k] = TemplatePDA(program, k.Family, k.Version, k.Variant)
		}
		for _, m := range []Pubkey{r.InMint, r.OutMint} {
			k := HintKey{e.Family, m}
			a.Hints[k] = HintPDA(program, k.Family, k.Mint)
		}
	}
	return a
}

// Fetched holds what the caller found: finalized templates (decoded bodies) and hints. Missing and
// unfinalized accounts are absent.
type Fetched struct {
	Templates map[TemplateKey]Template
	Hints     map[HintKey]Hint
}

// Choice is the check to run.
type Choice struct {
	Entry    int // index in the policy's entries
	Key      TemplateKey
	Template Template
	Params   Params
	Hint     *Hint
}

// ErrNoApplicableCheck means no entry of the policy has a template that applies to the request.
var ErrNoApplicableCheck = errors.New("no applicable check")

// Choose picks, in the policy's order and then by variant, the first finalized template whose
// applicability holds for the request with the hint found for its hinted side. A template whose
// body names another family or variant than its address is skipped. The program re-checks the
// applicability of whatever is chosen; the order is only the owner's preference.
func Choose(entries []CheckEntry, r Request, f Fetched, family *uint16) (Choice, error) {
	var tried []string
	for i, e := range entries {
		if i >= MaxEntries {
			break
		}
		if family != nil && e.Family != *family {
			continue
		}
		found := false
		for v := range MaxVariants {
			k := TemplateKey{e.Family, e.TemplateVersion, uint8(v)}
			t, ok := f.Templates[k]
			if !ok || t.Family != k.Family || t.Variant != k.Variant {
				continue
			}
			found = true
			var h *Hint
			switch t.HintSide {
			case HintIn:
				h = hintFor(f, e.Family, r.InMint)
			case HintOut:
				h = hintFor(f, e.Family, r.OutMint)
			}
			if Applies(t, r, h) {
				return Choice{Entry: i, Key: k, Template: t, Params: e.Params, Hint: h}, nil
			}
		}
		name := FamilyNames[e.Family]
		if name == "" {
			name = fmt.Sprintf("family %d", e.Family)
		}
		if !found {
			name += " (no published template)"
		}
		tried = append(tried, fmt.Sprintf("%s v%d", name, e.TemplateVersion))
	}
	if len(tried) == 0 {
		return Choice{}, fmt.Errorf("%w: the policy has no matching check entry", ErrNoApplicableCheck)
	}
	return Choice{}, fmt.Errorf("%w: tried %s", ErrNoApplicableCheck, strings.Join(tried, ", "))
}

func hintFor(f Fetched, family uint16, mint Pubkey) *Hint {
	h, ok := f.Hints[HintKey{family, mint}]
	if !ok {
		return nil
	}
	return &h
}

// Rendered is a check source ready to run.
type Rendered struct {
	Key       TemplateKey
	Canonical []byte
	SourceID  [32]byte
	Secrets   []string
}

// RenderChoice renders the chosen check for the request.
func RenderChoice(c Choice, r Request, d Decimals) (Rendered, error) {
	values, err := SlotValues(c.Template, r, d, c.Params, c.Hint)
	if err != nil {
		return Rendered{}, err
	}
	out, err := Render(c.Template, values)
	if err != nil {
		return Rendered{}, err
	}
	return Rendered{Key: c.Key, Canonical: out, SourceID: SourceID(out), Secrets: c.Template.Secrets()}, nil
}
