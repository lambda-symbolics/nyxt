;;;; SPDX-FileCopyrightText: Atlas Engineer LLC
;;;; SPDX-License-Identifier: BSD-3-Clause

(in-package :nyxt)

(-> binding-keys (sym:function-symbol &key (:buffer (maybe buffer)) (:modes list)) *)
(defun binding-keys
    (fn &key buffer
             (modes (if buffer
                        (enabled-modes buffer)
                        (mapcar #'make-instance (default-modes nil)))))
  ;; Do not instantiate `input-buffer' here. On CEF that creates a browser
  ;; view, and suggestion rendering calls this on a thread with no current
  ;; buffer. Creating and destroying that view takes the prompt's web view
  ;; with it.
  (let ((keymaps (delete nil (mapcar #'keymap modes))))
    (or (first (keymaps:pretty-binding-keys
                fn keymaps
                :print-style (keymaps:name (if buffer
                                               (keyscheme buffer)
                                               keyscheme:cua))))
        "unbound")))

(export-always 'current-keymaps)
(defun current-keymaps (buffer)
  "Return the list of `keymap' for BUFFER, ordered by priority.
If non-empty, return the result of BUFFER's `current-keymaps-hook' instead."
  (let ((keymaps
          (when (input-buffer-p buffer)
            (delete nil (mapcar #'keymap (enabled-modes buffer))))))
    (if (and (input-buffer-p buffer) (current-keymaps-hook buffer))
        (hooks:run-hook (current-keymaps-hook buffer) keymaps buffer)
        keymaps)))

(defun all-keymaps (window)
  "Return all keymaps for WINDOW, including the buffer keymaps and the
prompt buffer keymaps."
  (when-let ((buffer (and window (buffer window))))
    (delete nil
            (mapcar #'keymap
                    (append (enabled-modes buffer)
                            (when-let ((prompt (current-prompt-buffer window)))
                              (enabled-modes prompt)))))))

(-> pointer-event-p (keymaps:key) boolean)
(defun pointer-event-p (key)
  "Return non-nil if KEY is a pointer event."
  (coerce (str:starts-with? "button" (keymaps:key-value key))
          'boolean))

(defun keyspecs-without-keycode (keys)
  (keymaps:keys->keyspecs
   (mapcar (lambda (key) (keymaps:copy-key key :code 0))
           keys)))

(export-always 'keyspecs-with-keycode)
(defun keyspecs-with-keycode (keys)
  "Like `keymaps:keys->keyspecs' but display keycodes as well."
  (let ((no-code-specs (keyspecs-without-keycode keys)))
    (if (find-if (complement #'zerop) keys :key #'keymaps:key-code)
        (format nil "~s [~a]" no-code-specs (keymaps:keys->keyspecs keys))
        (format nil "~s" no-code-specs))))

(-> dispatch-command ((or sym:function-symbol function) &optional (maybe buffer)) *)
(export-always 'dispatch-command)
(defun dispatch-command (function &optional buffer)
  "Run FUNCTION asynchronously on BUFFER."
  (echo-dismiss)
  (let ((fn (if (symbolp function) (symbol-function function) function)))
    (multiple-value-bind (args runnable-p) (command-arguments fn buffer)
      (when runnable-p
        (run-async fn args)))))

(export-always 'key-fallback-buffer)
(defgeneric key-fallback-buffer (buffer)
  (:method ((buffer buffer))
    nil)
  (:method ((buffer message-buffer))
    (window-page-buffer buffer))
  (:documentation "Return the buffer whose bindings apply to the keys that are not
bound in BUFFER, or NIL."))

(defun window-page-buffer (buffer)
  "Return the buffer shown in the window of BUFFER, or NIL.
Return NIL if that buffer is BUFFER or a dead buffer."
  (when-let* ((window (window buffer))
              (page (buffer window)))
    (unless (or (eq page buffer) (dead-buffer-p page))
      page)))

(defun lookup-input-keys (keys buffer)
  "Look up KEYS in the keymaps of BUFFER.
If KEYS are not bound in BUFFER, look them up in the keymaps of the
`key-fallback-buffer' of BUFFER. Return the bound value, the matching keymap,
the translated key and the buffer of the matching keymap."
  (multiple-value-bind (bound-value keymap translated-key)
      (keymaps:lookup-key keys (current-keymaps buffer))
    (let ((fallback (unless bound-value
                      (key-fallback-buffer buffer))))
      (if fallback
          (multiple-value-bind (fallback-value fallback-keymap fallback-key)
              (keymaps:lookup-key keys (current-keymaps fallback))
            (if fallback-value
                (values fallback-value fallback-keymap fallback-key fallback)
                (values bound-value keymap translated-key buffer)))
          (values bound-value keymap translated-key buffer)))))

(export-always 'dispatch-input-event)
(defun dispatch-input-event (event buffer)
  "Dispatch keys in BUFFER `key-stack'.
Return nil to forward to renderer or non-nil otherwise."
  (with-accessors ((key-stack key-stack)) buffer
    (labels ((keyspecs (key &optional translated-key)
               (if translated-key
                   (let ((specs (keyspecs key))
                         (translated-specs (keyspecs translated-key)))
                     (if (string= specs translated-specs)
                         (format nil "~a" specs)
                         (format nil "~a (translated from ~a)"
                                 translated-specs
                                 specs)))
                   (keyspecs-with-keycode key))))
      (when (input-buffer-p buffer)
        (setf (last-event buffer) event))
      (when (prompt-buffer-p buffer)
        (run-thread "update-prompt-buffer"
          (update-prompt-input
           buffer
           (ps-eval :buffer buffer
             (ps:chain (nyxt/ps:qs document "#input") value)))))
      (multiple-value-bind (bound-function matching-keymap translated-key keymap-buffer)
          (the (values keyscheme:nyxt-keymap-value &rest t)
               (lookup-input-keys key-stack buffer))
        (cond
          ((and (input-buffer-p buffer)
                (forward-input-events-p buffer)
                (and matching-keymap
                     (not (str:starts-with-p "passthrough-mode"
                                             (keymaps:name matching-keymap)))
                     (not (str:starts-with-p "vi-insert-mode"
                                             (keymaps:name matching-keymap)))
                     (not (str:starts-with-p "terminal-mode"
                                             (keymaps:name matching-keymap)))))
           (log:debug "Forward key ~s." (keyspecs key-stack))
           (setf key-stack nil)
           nil)
          ((keymaps:keymap-p bound-function)
           (log:debug "Prefix binding ~a." (keyspecs key-stack translated-key))
           t)
          ((typep bound-function '(and (not null) (or symbol command)))
           (let* ((command
                    (typecase bound-function
                      (symbol (symbol-function
                               (resolve-user-symbol bound-function :command)))
                      (command bound-function)))
                  (matching-mode (find matching-keymap (enabled-modes keymap-buffer)
                                       :key #'keymap))
                  (target-buffer (if matching-mode
                                     (buffer matching-mode)
                                     keymap-buffer)))
             (log:debug "Found key binding ~a to ~a."
                        (keyspecs key-stack translated-key) bound-function)
             (setf (last-key buffer) (first key-stack)
                   key-stack nil)
             (run-thread "run-command"
               (funcall (command-dispatcher *browser*) command target-buffer))
             t))
          (t
           (log:debug "Fallback forward key ~s." (keyspecs key-stack))
           (setf key-stack nil)
           nil))))))

(defmethod ffi-focus-buffer :after (buffer)
  (on-signal-focus buffer))

(export-always 'dispatch-key-press)
(-> dispatch-key-press (buffer t keymaps:key) *)
(defun dispatch-key-press (buffer event key)
  "Handle KEY in BUFFER, the view that has focus.
The renderer delivers the event to that view. Return nil to forward KEY
to the view, or non-nil when BUFFER handled it."
  (alex:appendf (key-stack buffer) (list (keymaps:copy-key key)))
  (run-thread "on-signal-key-press"
    (on-signal-key-press buffer key))
  (dispatch-input-event event buffer))

(export-always 'dispatch-pointer-press)
(-> dispatch-pointer-press (buffer t keymaps:key) *)
(defun dispatch-pointer-press (buffer event key)
  "Handle a pointer press in BUFFER, the view under the pointer.
Return nil to forward the press to the view, or non-nil when BUFFER handled it."
  (alex:appendf (key-stack buffer) (list (keymaps:copy-key key)))
  (run-thread "on-signal-button-press"
    (on-signal-button-press buffer key))
  (dispatch-input-event event buffer))
