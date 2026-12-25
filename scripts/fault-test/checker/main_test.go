package main

import (
	"testing"

	"github.com/anishathalye/porcupine"
)

// A checker that never says no proves nothing. Each broken promise below is the
// smallest history that shows it.
func TestVerdicts(t *testing.T) {
	one := []line{{"cap", 1, "maya"}}
	two := []line{{"cap", 2, "maya"}}
	none := []line{}
	at := func(call, back int64, o operation) operation {
		o.Call, o.Return, o.Variant, o.User = call, back, "cap", "maya"
		return o
	}
	add := operation{Action: "add", Outcome: "accepted"}
	remove := operation{Action: "remove", Expected: 1, Outcome: "accepted"}
	refused := operation{Action: "remove", Expected: 1, Outcome: "refused", Code: "BAG_CHANGED"}
	lower := operation{Action: "decrease", Outcome: "accepted"}
	maybe := operation{Action: "add", Outcome: "unknown"}
	sees := func(bag []line) operation { return operation{Action: "read", Outcome: "accepted", Bag: bag} }
	confirmed := operation{ID: "a", Action: "add", Outcome: "accepted", Answers: 1}
	with := func(bag []line) operation {
		return operation{Action: "read", Outcome: "accepted", Bag: bag, After: "a"}
	}

	for name, test := range map[string]struct {
		want    porcupine.CheckResult
		history []operation
	}{
		"edits in turn": {porcupine.Ok, []operation{
			at(1, 2, add), at(3, 4, sees(one)), at(5, 6, remove), at(7, 8, sees(none))}},
		"two at once, in either order": {porcupine.Ok, []operation{
			at(1, 9, add), at(2, 8, add), at(3, 4, sees(one)), at(10, 11, sees(two))}},
		"an unanswered edit that did arrive": {porcupine.Ok, []operation{
			at(1, 99, maybe), at(5, 6, sees(one))}},
		"an unanswered edit that never arrived": {porcupine.Ok, []operation{
			at(1, 99, maybe), at(5, 6, sees(none))}},
		"an answer with the bag as it was later on": {porcupine.Ok, []operation{
			at(1, 9, confirmed), at(2, 3, add), at(1, 9, with(two))}},
		"an answer with the bag from before the edit": {porcupine.Illegal, []operation{
			at(1, 9, confirmed), at(1, 9, with(none))}},
		"one edit counted twice": {porcupine.Illegal, []operation{
			at(1, 2, add), at(3, 4, sees(two))}},
		"a confirmed edit that vanished": {porcupine.Illegal, []operation{
			at(1, 2, add), at(3, 4, sees(none))}},
		"an old bag after a newer one": {porcupine.Illegal, []operation{
			at(1, 2, add), at(3, 4, add), at(5, 6, sees(two)), at(7, 8, sees(one))}},
		"refused, then applied anyway": {porcupine.Illegal, []operation{
			at(1, 2, add), at(3, 4, add), at(5, 6, refused), at(7, 8, lower), at(9, 10, sees(none))}},
		"refused for a reason that wasn't true": {porcupine.Illegal, []operation{
			at(1, 2, add), at(3, 4, refused)}},
	} {
		if got, _ := check(test.history); got != test.want {
			t.Errorf("%s: got %s, want %s", name, got, test.want)
		}
	}
}
