/* Rust's std links libunwind for its backtraces even when a panic aborts. This target has no
 * unwinder, so these two stand in for it: a backtrace finds no frames. */
int _Unwind_Backtrace(void *trace, void *argument) { return 5; /* _URC_END_OF_STACK */ }
unsigned long _Unwind_GetIP(void *context) { return 0; }
