package node

// setOptOutListForTesting makes list the held opt-out list (nil: none) and sets whether the daemon knows
// the current list, as a fetch or an assignments response would (tests of the node resolver's domains).
func (d *Daemon) setOptOutListForTesting(list *optOutList, known bool) {
	d.optOutList.Store(list)
	d.optOutKnown.Store(known)
}
