//go:build darwin

package main

/*
#include <mach/mach.h>
#include <sys/sysctl.h>
#include <stdlib.h>

static int darwin_mem_mb(long long *total_mb, long long *free_mb) {
    uint64_t memsize = 0;
    size_t len = sizeof(memsize);
    if (sysctlbyname("hw.memsize", &memsize, &len, NULL, 0) != 0) {
        return -1;
    }
    vm_size_t page_size = 0;
    if (host_page_size(mach_host_self(), &page_size) != KERN_SUCCESS || page_size == 0) {
        page_size = 16384;
    }
    vm_statistics64_data_t vmstat;
    mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
    if (host_statistics64(mach_host_self(), HOST_VM_INFO64, (host_info64_t)&vmstat, &count) != KERN_SUCCESS) {
        return -1;
    }
    uint64_t avail_pages = (uint64_t)vmstat.free_count
        + (uint64_t)vmstat.inactive_count
        + (uint64_t)vmstat.speculative_count
        + (uint64_t)vmstat.purgeable_count;
    *total_mb = (long long)(memsize / (1024ULL * 1024ULL));
    *free_mb = (long long)((avail_pages * (uint64_t)page_size) / (1024ULL * 1024ULL));
    return 0;
}

static double posix_load1m(void) {
    double avgs[1] = {0.0};
    if (getloadavg(avgs, 1) < 1) {
        return 0.0;
    }
    return avgs[0];
}
*/
import "C"

import (
	"math"
	"syscall"
)

func collectRAMMB() (totalMB, freeMB, usedPct int) {
	var t, f C.longlong
	if C.darwin_mem_mb(&t, &f) != 0 {
		return 0, 0, 0
	}
	totalMB = int(t)
	freeMB = int(f)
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
	return math.Round(float64(C.posix_load1m())*100) / 100
}

func collectDiskFreeGB() float64 {
	var st syscall.Statfs_t
	if err := syscall.Statfs("/", &st); err != nil {
		return 0
	}
	freeBytes := float64(st.Bavail) * float64(st.Bsize)
	return math.Round((freeBytes/(1024*1024*1024))*10) / 10
}
