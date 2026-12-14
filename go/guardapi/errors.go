// Package guardapi is the Molpha Guard API: it reads a Guard policy and the templates and hints it may
// use from chain, chooses the check that applies to a swap, renders it (guardcheck), fills Molpha's
// CoinGecko key, seals the source for the Molpha nodes, runs it as a private round on a Molpha gateway
// and returns the verdict with its attestation and coalition key. The gateway sees an ordinary private
// source; the Guard program re-renders the source on chain and is the only judge of the swap.
package guardapi

import (
	"fmt"
	"net/http"
)

// Error is a refusal with its HTTP status and a stable code.
type Error struct {
	Status     int
	Code       string
	Message    string
	RetryAfter string
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

func fail(status int, code, format string, args ...any) *Error {
	return &Error{Status: status, Code: code, Message: fmt.Sprintf(format, args...)}
}

func unavailable(code, retryAfter, format string, args ...any) *Error {
	e := fail(http.StatusServiceUnavailable, code, format, args...)
	e.RetryAfter = retryAfter
	return e
}

// statusCanceled marks a request whose caller went away; nothing is written for it.
const statusCanceled = 499
