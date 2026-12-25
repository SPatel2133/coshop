// Could each room's recorded history have come from one bag that handles one
// edit at a time, in an order that respects real time? If not, some shopper was
// told something that wasn't true.
//
// The rules in apply are the product's promises, written without looking at the
// server's own event numbers. Searching for a valid order is Porcupine's job.
package main

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/anishathalye/porcupine"
)

type line struct {
	Variant  string `json:"variant"`
	Quantity int    `json:"quantity"`
	Picker   string `json:"picker"`
}

// One request, with the first definite answer that anyone received for it.
type operation struct {
	ID       string `json:"id"`
	Client   int    `json:"client"`
	User     string `json:"user"`
	Action   string `json:"action"` // add, decrease, remove or read
	Variant  string `json:"variant"`
	Expected int    `json:"expected"`
	Outcome  string `json:"outcome"` // accepted, refused or unknown
	Code     string `json:"code"`
	Bag      []line `json:"bag"`     // null when nobody saw the bag it produced
	After    string `json:"after"`   // for a read: the edit whose answer it came with
	Answers  int    `json:"answers"` // for an edit: how many such reads there are
	Call     int64  `json:"call"`
	Return   int64  `json:"return"`
}

type room struct {
	Name       string      `json:"name"`
	Operations []operation `json:"operations"`
}

type bag map[string]line

// What a room holds, and the answers still due. A bag that arrives with an
// answer has to include the edit it confirms, so it can't be read any earlier.
// Both are text, so that equal states compare as equal.
type state struct{ bag, due string }

func owe(due, id string, answers int) string {
	return due + strings.Repeat("<"+id+">", answers)
}

func spell(b bag) string {
	var text strings.Builder
	for _, id := range slices.Sorted(maps.Keys(b)) {
		fmt.Fprintf(&text, "%s x%d %s\n", id, b[id].Quantity, b[id].Picker)
	}
	return text.String()
}

func read(text string) bag {
	b := bag{}
	for _, row := range strings.Split(strings.TrimSuffix(text, "\n"), "\n") {
		var l line
		if _, err := fmt.Sscanf(row, "%s x%d %s", &l.Variant, &l.Quantity, &l.Picker); err == nil {
			b[l.Variant] = l
		}
	}
	return b
}

// The bag after an edit, or the reason that edit has to be refused.
func apply(before bag, edit operation) (bag, string) {
	current, found := before[edit.Variant]
	switch {
	case edit.Action == "read":
		return before, ""
	case edit.Action == "add" && current.Quantity == 99:
		return before, "INVALID_BAG"
	case edit.Action != "add" && !found:
		return before, "BAG_CHANGED"
	case edit.Action != "add" && current.Picker != edit.User:
		return before, "BAG_PICKER_ONLY"
	case edit.Action == "remove" && current.Quantity != edit.Expected:
		return before, "BAG_CHANGED"
	case edit.Action == "decrease" && current.Quantity == 1:
		return before, "INVALID_BAG"
	}
	after := maps.Clone(before)
	switch edit.Action {
	case "add":
		if !found {
			current = line{Variant: edit.Variant, Picker: edit.User}
		}
		current.Quantity++
		after[edit.Variant] = current
	case "decrease":
		current.Quantity--
		after[edit.Variant] = current
	case "remove":
		delete(after, edit.Variant)
	}
	return after, ""
}

func step(from, input, _ any) (bool, any) {
	room := from.(state)
	edit := input.(operation)
	after, refusal := apply(read(room.bag), edit)
	if edit.Outcome == "refused" {
		return refusal == edit.Code, room
	}
	if edit.Outcome == "unknown" {
		// Placed after everything else, an edit that never arrived changes nothing.
		return true, state{spell(after), room.due}
	}
	next := state{spell(after), owe(room.due, edit.ID, edit.Answers)}
	if edit.After != "" {
		if !strings.Contains(room.due, "<"+edit.After+">") {
			return false, room
		}
		next.due = strings.Replace(room.due, "<"+edit.After+">", "", 1)
	}
	if edit.Bag != nil {
		shown := bag{}
		for _, l := range edit.Bag {
			shown[l.Variant] = l
		}
		return refusal == "" && spell(shown) == next.bag, next
	}
	return refusal == "", next
}

var model = porcupine.Model{
	Init: func() any { return state{} },
	Step: step,
	DescribeOperation: func(input, _ any) string {
		o := input.(operation)
		if o.Action == "read" {
			return "sees the bag"
		}
		text := o.Action + " " + o.Variant
		if o.Action == "remove" {
			text += fmt.Sprintf(" (expecting %d)", o.Expected)
		}
		return strings.TrimSpace(text + ": " + o.Outcome + " " + o.Code)
	},
	DescribeState: func(s any) string { return s.(state).bag },
}

func check(operations []operation) (porcupine.CheckResult, porcupine.LinearizationInfo) {
	history := make([]porcupine.Operation, len(operations))
	for i, o := range operations {
		history[i] = porcupine.Operation{ClientId: o.Client, Input: o, Call: o.Call, Return: o.Return}
	}
	return porcupine.CheckOperationsVerbose(model, history, time.Minute)
}

func main() {
	failed := false
	for _, path := range os.Args[1:] {
		text, err := os.ReadFile(path)
		if err != nil {
			panic(err)
		}
		var rooms []room
		if err := json.Unmarshal(text, &rooms); err != nil {
			panic(err)
		}
		for _, r := range rooms {
			result, info := check(r.Operations)
			fmt.Printf("%s %s: %s (%d operations)\n", filepath.Base(path), r.Name, result, len(r.Operations))
			if result != porcupine.Ok {
				failed = true
				picture := strings.TrimSuffix(path, ".json") + "-" + r.Name + ".html"
				if err := porcupine.VisualizePath(model, info, picture); err != nil {
					panic(err)
				}
				fmt.Println("  no valid order exists; see", picture)
			}
		}
	}
	if failed {
		os.Exit(1)
	}
}
