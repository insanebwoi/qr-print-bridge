package com.qrprint.bridge

import java.io.File
import java.net.ConnectException
import java.net.NoRouteToHostException

/**
 * Prints one PDF on the configured printer and waits until the printer says
 * the job is finished. Used both by the always-on service and the Test Print button.
 *
 * Copes with the printer going away: it waits for the printer to come back (up to
 * [waitForPrinterMs]) instead of failing, and if the printer restarted and forgot a job,
 * that job is sent once more.
 */
class PrintEngine(private val settings: Settings, private val workDir: File) {

    /** Throws with a readable message if anything goes wrong. */
    fun print(
        pdf: File, jobName: String, copies: Int, color: Boolean, paper: Paper = Paper.A4,
        progress: ((Stage, Int, Int, String) -> Unit)? = null,
        waitForPrinterMs: Long = 0,
        log: (String) -> Unit,
    ) {
        val info = waitReady(waitForPrinterMs, progress, log)
        log("Printer: ${info.name}, formats: ${info.formats.joinToString()}")
        // Some printers list their sizes with extra words (e.g. _borderless); compare the size part only.
        val sizeKey = paper.media.substringAfterLast('_')
        if (info.media.isNotEmpty() && info.media.none { it.endsWith(sizeKey) || it.contains("_$sizeKey") }) {
            throw IppException("This printer has no ${paper.label} paper size (it supports ${info.media.take(8).joinToString()})")
        }

        progress?.invoke(Stage.PREPARING, 0, 0, "")
        val docs = DocumentConverter(workDir).prepare(pdf, info, copies, color, paper)
        try {
            docs.forEachIndexed { i, doc ->
                var resent = false
                var connectTries = 0
                while (true) {
                    log("Sending ${i + 1}/${docs.size} as ${doc.format} (${doc.file.length() / 1024} KB)")
                    progress?.invoke(Stage.PRINTING, i + 1, docs.size, "")
                    // The printer's address may have changed while we waited, so ask Settings each time.
                    val ipp = settings.ippClient()
                    val upBefore = runCatching { ipp.getPrinterInfo().upTime }.getOrDefault(-1)
                    val jobId = try {
                        ipp.printJob(doc.file, doc.format, jobName, doc.copies, color, paper.media)
                    } catch (e: Exception) {
                        // Could not even connect: nothing reached the printer, so it is safe to try again.
                        if ((e is ConnectException || e is NoRouteToHostException) && ++connectTries <= 3 && waitForPrinterMs > 0) {
                            log("Printer not answering (${e.message}) — waiting for it")
                            waitReady(waitForPrinterMs, progress, log)
                            continue
                        }
                        throw e
                    }
                    val end = waitForJob(jobId, upBefore, log) { stopped, reason ->
                        progress?.invoke(if (stopped) Stage.STOPPED else Stage.PRINTING, i + 1, docs.size, reason)
                    }
                    if (end == End.DONE) break
                    // The printer restarted (power cut) before finishing and has forgotten the job.
                    if (resent || waitForPrinterMs == 0L) throw IppException("The printer restarted before finishing this job")
                    resent = true
                    log("The printer restarted before finishing — sending part ${i + 1} again")
                    waitReady(waitForPrinterMs, progress, log)
                }
            }
        } finally {
            docs.map { it.file }.filter { it != pdf }.forEach { it.delete() }
        }
    }

    /**
     * Returns the printer's details once it is reachable and ready. While it is off, offline or
     * out of paper, the order shows "Printer stopped · why" and this keeps checking, for up to [maxMs].
     */
    private fun waitReady(maxMs: Long, progress: ((Stage, Int, Int, String) -> Unit)?, log: (String) -> Unit): PrinterInfo {
        val deadline = System.currentTimeMillis() + maxMs
        var told = ""
        while (true) {
            val result = runCatching { settings.ippClient().getPrinterInfo() }
            val info = result.getOrNull()
            if (info != null && info.ready) {
                if (told.isNotEmpty()) log("Printer is back — carrying on")
                return info
            }
            val why = if (info == null) "Printer offline" else OrderAlerts.friendly(info.blockingReasons)
            if (System.currentTimeMillis() >= deadline) {
                throw IppException(if (info == null) "Printer not reachable: ${result.exceptionOrNull()?.message}" else "Printer not ready: $why")
            }
            if (why != told) {
                told = why
                log("Waiting for the printer: $why")
                progress?.invoke(Stage.STOPPED, 0, 0, why)
            }
            if (!Wake.sleep(5_000)) throw InterruptedException()
        }
    }

    private enum class End { DONE, LOST }

    private fun waitForJob(jobId: Int, upTimeAtSend: Int, log: (String) -> Unit, stoppedChanged: (Boolean, String) -> Unit): End {
        val deadline = System.currentTimeMillis() + 20 * 60_000L
        var lastState = Int.MIN_VALUE
        var stopped = false
        var stopWhy = ""
        fun setStopped(s: Boolean, why: String) {
            if (s == stopped && why == stopWhy) return
            stopped = s; stopWhy = why
            stoppedChanged(s, why)
        }
        while (System.currentTimeMillis() < deadline) {
            val ipp = settings.ippClient()
            val state = runCatching { ipp.jobState(jobId) }.getOrElse { -1 }
            if (state != lastState) { log("Printer job $jobId state $state"); lastState = state }
            when (state) {
                9 -> return End.DONE // completed
                7 -> throw IppException("Job was cancelled at the printer")
                8 -> throw IppException("Printer aborted the job")
                -1 -> setStopped(true, "Printer offline") // Wi-Fi drop or power cut: keep waiting
                IppClient.JOB_UNKNOWN -> {
                    // The printer has no record of the job. If it restarted since we sent it, the job
                    // was lost; otherwise it finished and was cleared from the printer's list.
                    val up = runCatching { ipp.getPrinterInfo().upTime }.getOrDefault(-1)
                    return if (up >= 0 && upTimeAtSend >= 0 && up < upTimeAtSend) End.LOST else End.DONE
                }
                6 -> {
                    // Stopped: usually paper out or a jam. Report it but keep waiting,
                    // since refilling paper lets the printer carry on.
                    val reasons = runCatching { ipp.getPrinterInfo().blockingReasons }.getOrDefault(emptyList())
                    setStopped(true, OrderAlerts.friendly(reasons))
                }
                else -> setStopped(false, "")
            }
            if (!Wake.sleep(if (state == -1) 4_000 else 2_000)) throw InterruptedException()
        }
        throw IppException("Printer did not finish the job within 20 minutes")
    }
}
