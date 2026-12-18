package repo

import (
	"context"
	"time"
)

// PendingCount is how many uploaded-but-unregistered files an owner holds.
func (s *Store) PendingCount(ctx context.Context, owner string) (int, error) {
	var n int
	err := s.pool.QueryRow(ctx,
		`SELECT count(*) FROM files WHERE owner=$1 AND status='pending'`, owner).Scan(&n)
	return n, err
}

// ExpirePending deletes up to `limit` pending files created before `olderThan`. It returns the
// number deleted and the CIDs (file and thumbnail) that no remaining row references, so the
// caller can unpin them. Identical public photos share a CID across owners, so a CID is only
// released when nothing else points at it.
func (s *Store) ExpirePending(ctx context.Context, olderThan time.Time, limit int) ([]string, int, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, 0, err
	}
	defer tx.Rollback(ctx) //nolint:errcheck

	// Statement 1: delete. (A single CTE would not work: its other parts still see the rows.)
	rows, err := tx.Query(ctx, `
		DELETE FROM files WHERE id IN (
			SELECT id FROM files WHERE status='pending' AND created_at < $1
			ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED)
		RETURNING cid, thumb_cid`, olderThan, limit)
	if err != nil {
		return nil, 0, err
	}
	var candidates []string
	deleted := 0
	for rows.Next() {
		var cid string
		var thumb *string
		if err := rows.Scan(&cid, &thumb); err != nil {
			rows.Close()
			return nil, 0, err
		}
		deleted++
		candidates = append(candidates, cid)
		if thumb != nil {
			candidates = append(candidates, *thumb)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	if deleted == 0 {
		return nil, 0, tx.Commit(ctx)
	}

	// Statement 2: keep only CIDs nothing else references.
	rows, err = tx.Query(ctx, `
		SELECT DISTINCT c FROM unnest($1::text[]) AS c
		WHERE NOT EXISTS (SELECT 1 FROM files f WHERE f.cid = c OR f.thumb_cid = c)`, candidates)
	if err != nil {
		return nil, 0, err
	}
	var orphans []string
	for rows.Next() {
		var c string
		if err := rows.Scan(&c); err != nil {
			rows.Close()
			return nil, 0, err
		}
		orphans = append(orphans, c)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	return orphans, deleted, tx.Commit(ctx)
}
