//go:build linux

package main

import (
	"bufio"
	"math"
	"os"
	"strconv"
	"strings"
	"syscall"
)

func collectRAMMB() (totalMB, freeMB, usedPct int) {
	f, err := os.Open("/proc/meminfo")
	if err != nil {
		return 0, 0, 0
	}
	defer f.Close()
	vals := map[string]int64{}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) >= 2 {
			if n, err := strconv.ParseInt(fields[1], 10, 64); err == nil {
				vals[strings.TrimSuffix(fields[0], ":")] = n
			}
		}
	}
	totalMB = int(vals["MemTotal"] / 1024)
	availKB := vals["MemAvailable"]
	if availKB == 0 {
		availKB = vals["MemFree"]
	}
	freeMB = int(availKB / 1024)
	if totalMB > 0 {
		pct := int(math.Round(float64(totalMB-freeMB) / float64(totalMB) * 100.0))
		if pct < 0 {
			pct = 0
		} else if pct > 100 {
			pct = 100
		}
		usedPct = pct
	}
	return totalMB, freeMB, usedPct
}

func collectLoad1m() float64 {
	raw, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 {
		return 0
	}
	v, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return 0
	}
	return math.Round(v*100) / 100
}

func collectDiskFreeGB() float64 {
	var st syscall.Statfs_t
	if err := syscall.Statfs("/", &st); err != nil {
		return 0
	}
	freeBytes := float64(st.Bavail) * float64(st.Bsize)
	return math.Round((freeBytes/(1024*1024*1024))*10) / 10
}
