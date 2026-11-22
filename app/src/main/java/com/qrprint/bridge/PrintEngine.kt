package com.qrprint.bridge

import java.io.File

/**
 * Prints one PDF on the configured printer and waits until the printer says
 * the job is finished. Used both by the always-on service and the Test Print button.
 */
class PrintEngine(private val settings: Settings, private val workDir: File) {

    /** Throws with a readable message if anything goes wrong. */
    fun print(pdf: File, jobName: String, copies: Int, color: Boolean, paper: Paper = Paper.A4, log: (String) -> Unit) {
        val ipp = settings.ippClient()
        val info = ipp.getPrinterInfo()
        if (!info.ready) {
            throw IppException("Printer not ready: ${info.blockingReasons.ifEmpty { listOf("stopped") }.joinToString()}")
        }
        log("Printer: ${info.name}, formats: ${info.formats.joinToString()}")
        // Some printers list their sizes with extra words (e.g. _borderless); compare the size part only.
        val sizeKey = paper.media.substringAfterLast('_')
        if (info.media.isNotEmpty() && info.media.none { it.endsWith(sizeKey) || it.contains("_$sizeKey") }) {
            throw IppException("This printer has no ${paper.label} paper size (it supports ${info.media.take(8).joinToString()})")
        }

        val docs = DocumentConverter(workDir).prepare(pdf, info, copies, color, paper)
        try {
            docs.forEachIndexed { i, doc ->
                log("Sending ${i + 1}/${docs.size} as ${doc.format} (${doc.file.length() / 1024} KB)")
                val jobId = ipp.printJob(doc.file, doc.format, jobName, doc.copies, color, paper.media)
                waitForJob(ipp, jobId, log)
            }
        } finally {
            docs.map { it.file }.filter { it != pdf }.forEach { it.delete() }
        }
    }

    private fun waitForJob(ipp: IppClient, jobId: Int, log: (String) -> Unit) {
        val deadline = System.currentTimeMillis() + 15 * 60_000L
        var lastState = -1
        while (System.currentTimeMillis() < deadline) {
            val state = runCatching { ipp.jobState(jobId) }.getOrElse { -1 }
            if (state != lastState) { log("Printer job $jobId state $state"); lastState = state }
            when (state) {
                9 -> return // completed
                7 -> throw IppException("Job was cancelled at the printer")
                8 -> throw IppException("Printer aborted the job")
                6 -> {
                    // Stopped: usually paper out or a jam. Report it but keep waiting a while,
                    // since refilling paper lets the printer carry on.
                    val reasons = runCatching { ipp.getPrinterInfo().blockingReasons }.getOrDefault(emptyList())
                    log("Printer stopped: ${reasons.joinToString().ifEmpty { "unknown" }}")
                }
            }
            Thread.sleep(2_000)
        }
        throw IppException("Printer did not finish the job within 15 minutes")
    }
}
