package main

/*
#cgo LDFLAGS: -lsqlite3
#include <sqlite3.h>
#include <stdlib.h>

static int open_ro_db(const char *uri, sqlite3 **db) {
    int rc = sqlite3_open_v2(uri, db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, NULL);
    if (rc == SQLITE_OK && *db != NULL) {
        sqlite3_busy_timeout(*db, 1000);
        sqlite3_exec(*db, "PRAGMA query_only = ON;", NULL, NULL, NULL);
    }
    return rc;
}

static const char* col_text(sqlite3_stmt *stmt, int col) {
    const unsigned char *s = sqlite3_column_text(stmt, col);
    return s ? (const char *)s : "";
}

static int col_is_null(sqlite3_stmt *stmt, int col) {
    return sqlite3_column_type(stmt, col) == SQLITE_NULL;
}
*/
import "C"

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unsafe"
)

func pollT3ThreadsSQLite(projects []Project, t3Home, envID string, maxProjects int) ([]ThreadInfo, bool) {
	base := t3Home
	if base == "" {
		home, _ := os.UserHomeDir()
		base = filepath.Join(home, ".t3")
	}
	dbPath := filepath.Join(base, "userdata", "statev2.sqlite")
	info, err := os.Stat(dbPath)
	if err != nil || info.IsDir() {
		return nil, false
	}

	batch := projects
	if len(batch) > maxProjects {
		batch = batch[:maxProjects]
	}
	byRoot := make(map[string]Project, len(batch))
	for _, p := range batch {
		if p.Path == "" {
			continue
		}
		norm := normalizePath(p.Path)
		byRoot[norm] = p
	}
	if len(byRoot) == 0 {
		return []ThreadInfo{}, true
	}

	if envID == "" {
		envID = readT3EnvironmentID(t3Home)
	}
	now := nowISO()

	uri := "file:" + dbPath + "?mode=ro"
	cURI := C.CString(uri)
	defer C.free(unsafe.Pointer(cURI))

	var db *C.sqlite3
	if C.open_ro_db(cURI, &db) != C.SQLITE_OK || db == nil {
		if db != nil {
			C.sqlite3_close(db)
		}
		return nil, false
	}
	defer C.sqlite3_close(db)

	// 1. Match project IDs by workspace_root
	qProj := C.CString("SELECT project_id, workspace_root FROM projection_projects WHERE deleted_at IS NULL")
	defer C.free(unsafe.Pointer(qProj))
	var stmtProj *C.sqlite3_stmt
	if C.sqlite3_prepare_v2(db, qProj, -1, &stmtProj, nil) != C.SQLITE_OK {
		return nil, false
	}
	matched := make(map[string]Project)
	for C.sqlite3_step(stmtProj) == C.SQLITE_ROW {
		pid := C.GoString(C.col_text(stmtProj, 0))
		root := normalizePath(C.GoString(C.col_text(stmtProj, 1)))
		if proj, ok := byRoot[root]; ok {
			matched[pid] = proj
		}
	}
	C.sqlite3_finalize(stmtProj)

	if len(matched) == 0 {
		return []ThreadInfo{}, true
	}

	// 2. Query active/recent threads for matched projects
	ids := make([]string, 0, len(matched))
	placeholders := make([]string, 0, len(matched))
	for pid := range matched {
		ids = append(ids, pid)
		placeholders = append(placeholders, "?")
	}

	query := fmt.Sprintf(`
		SELECT
			t.thread_id,
			t.project_id,
			t.title,
			t.updated_at,
			COALESCE(c.item_count, 0) AS item_count,
			(
				SELECT r.status
				FROM orchestration_v2_projection_runs r
				WHERE r.thread_id = t.thread_id
				ORDER BY r.ordinal DESC
				LIMIT 1
			) AS latest_status,
			json_extract(t.payload_json, '$.settledAt') AS settled_at,
			json_extract(t.payload_json, '$.settledOverride') AS settled_override,
			json_extract(t.payload_json, '$.snoozedUntil') AS snoozed_until,
			json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_thread_id
		FROM orchestration_v2_projection_threads t
		LEFT JOIN orchestration_v2_projection_thread_item_counts c
			ON c.thread_id = t.thread_id
		WHERE t.deleted_at IS NULL
		  AND t.archived_at IS NULL
		  AND t.project_id IN (%s)
		ORDER BY t.updated_at DESC
	`, strings.Join(placeholders, ","))

	cQuery := C.CString(query)
	defer C.free(unsafe.Pointer(cQuery))

	var stmt *C.sqlite3_stmt
	if C.sqlite3_prepare_v2(db, cQuery, -1, &stmt, nil) != C.SQLITE_OK {
		return nil, false
	}
	defer C.sqlite3_finalize(stmt)

	// Bind project IDs (keep C strings alive until finalize)
	cIDs := make([]*C.char, len(ids))
	for i, pid := range ids {
		cIDs[i] = C.CString(pid)
		defer C.free(unsafe.Pointer(cIDs[i]))
		C.sqlite3_bind_text(stmt, C.int(i+1), cIDs[i], -1, nil)
	}

	perProject := make(map[string]int, len(matched))
	observed := make([]ThreadInfo, 0, 16)
	for C.sqlite3_step(stmt) == C.SQLITE_ROW {
		tid := C.GoString(C.col_text(stmt, 0))
		pid := C.GoString(C.col_text(stmt, 1))
		if perProject[pid] >= 12 {
			continue
		}
		perProject[pid]++

		title := C.GoString(C.col_text(stmt, 2))
		if title == "" {
			title = "(untitled)"
		}
		updatedAt := C.GoString(C.col_text(stmt, 3))
		if updatedAt == "" {
			updatedAt = now
		}
		itemCount := int(C.sqlite3_column_int(stmt, 4))
		status := C.GoString(C.col_text(stmt, 5))
		if status == "" {
			status = "idle"
		}
		settledAt := ""
		if C.col_is_null(stmt, 6) == 0 {
			settledAt = C.GoString(C.col_text(stmt, 6))
		}
		settledOverride := ""
		if C.col_is_null(stmt, 7) == 0 {
			settledOverride = C.GoString(C.col_text(stmt, 7))
		}
		settled := settledAt != "" || settledOverride == "settled"
		if settled && status != "running" && status != "waiting" && status != "failed" {
			continue
		}

		snoozedUntil := ""
		if C.col_is_null(stmt, 8) == 0 {
			snoozedUntil = C.GoString(C.col_text(stmt, 8))
		}
		snoozed := snoozedUntil != "" && snoozedUntil > now

		var parentID *string
		if C.col_is_null(stmt, 9) == 0 {
			s := C.GoString(C.col_text(stmt, 9))
			if s != "" {
				parentID = &s
			}
		}

		var link *string
		if envID != "" {
			l := fmt.Sprintf("[%s](t3-thread://v2/%s/%s)", title, envID, tid)
			link = &l
		}

		proj := matched[pid]
		observed = append(observed, ThreadInfo{
			ThreadID:       tid,
			ProjectID:      pid,
			ProjectTitle:   proj.Title,
			ProjectPath:    proj.Path,
			Title:          title,
			Link:           link,
			Status:         status,
			Settled:        settled,
			Snoozed:        snoozed,
			ItemCount:      itemCount,
			UpdatedAt:      updatedAt,
			ParentThreadID: parentID,
		})
	}
	return observed, true
}
