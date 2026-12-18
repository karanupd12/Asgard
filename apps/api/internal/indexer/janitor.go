package indexer

import (
	"context"
	"log/slog"
	"time"

	"asgard/api/internal/repo"
	"asgard/api/internal/storage"
)

// Janitor removes uploads that were pinned but never registered on-chain (the user closed the
// tab, rejected the tx, or a script is spamming uploads). Without it, anyone with a wallet can
// fill the IPFS node for free: the upload endpoint pins before any gas is spent.
type Janitor struct {
	Store    *repo.Store
	Storage  storage.Provider
	TTL      time.Duration
	Interval time.Duration
	Log      *slog.Logger
}

func (j *Janitor) Run(ctx context.Context) {
	t := time.NewTicker(j.Interval)
	defer t.Stop()
	for {
		j.sweep(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (j *Janitor) sweep(ctx context.Context) {
	for { // drain in batches so one sweep can't hold a long transaction
		cids, n, err := j.Store.ExpirePending(ctx, time.Now().Add(-j.TTL), 200)
		if err != nil {
			if ctx.Err() == nil {
				j.Log.Warn("janitor: expire pending", "err", err)
			}
			return
		}
		for _, c := range cids {
			if err := j.Storage.Unpin(ctx, c); err != nil {
				// The row is gone; a failed unpin only leaks storage. Log and move on.
				j.Log.Warn("janitor: unpin", "cid", c, "err", err)
			}
		}
		if n > 0 {
			j.Log.Info("janitor: expired pending uploads", "files", n, "unpinned", len(cids))
		}
		if n < 200 {
			return
		}
	}
}
