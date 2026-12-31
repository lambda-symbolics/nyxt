;;;; SPDX-FileCopyrightText: Atlas Engineer LLC
;;;; SPDX-License-Identifier: BSD-3-Clause

(in-package :nyxt)

(define-class session-file (files:data-file nyxt-lisp-file)
  ((files:base-path #p"session/default")
   (files:name "session"))
  (:export-class-name-p t)
  (:documentation "The file of the buffers that were open in the last session.
The content is a list of entries in the order of `buffer-list'. Each entry is a
property list with the keys :URL and :TITLE. The entry of the buffer that was
shown also has the key :CURRENT."))

(defmethod files:serialize ((profile nyxt-profile) (file session-file) stream &key)
  (uiop:with-safe-io-syntax (:package :nyxt)
    (write-string "(" stream)
    (dolist (entry (files:content file))
      (write-string +newline+ stream)
      (prin1 entry stream))
    (write-string +newline+ stream)
    (write-string ")" stream)))

(defmethod files:deserialize ((profile nyxt-profile) (file session-file) raw-content &key)
  (let* ((*package* (find-package :nyxt))
         (entries (safe-read raw-content nil nil)))
    (when (listp entries)
      (loop for entry in entries
            for url = (and (listp entry) (getf entry :url))
            when (and (stringp url)
                      (not (url-empty-p (ignore-errors (quri:uri url)))))
              collect (append (list :url url
                                    :title (let ((title (getf entry :title)))
                                             (if (stringp title) title "")))
                              (when (getf entry :current)
                                (list :current t)))))))

(defvar *session-lock* (bt:make-recursive-lock "session")
  "A lock that serializes the writes of the session file.")

(defvar *session-title-urls* (tg:make-weak-hash-table :weakness :key :test 'eq)
  "A table that associates buffers with the URL that each buffer had when a title
change of the buffer was last saved.")

(defun session-entries ()
  "Return the session entries of the open buffers.
Buffers that leave no browsing record and buffers without a URL are left out.
See `session-file' for the format of an entry."
  (let ((current (when-let ((window (current-window t)))
                   (buffer window))))
    (loop for buffer in (buffer-list)
          when (and (web-buffer-p buffer)
                    (not (nosave-buffer-p buffer))
                    (not (url-empty-p (url buffer))))
            collect (append (list :url (render-url (url buffer))
                                  :title (or (title buffer) ""))
                            (when (eq buffer current)
                              (list :current t))))))

(defun save-session (browser)
  "Write the open buffers to the session file of BROWSER.
The file is only written if its content differs from the open buffers."
  (bt:with-recursive-lock-held (*session-lock*)
    (let ((entries (session-entries))
          (file (session-file browser)))
      (unless (equal entries (files:content file))
        (setf (files:content file) entries)))))

(defun note-session-change (browser)
  "Write the open buffers to the session file of BROWSER unless Nyxt is quitting.
The buffers that are deleted while Nyxt quits therefore stay in the file."
  (when (and (slot-value browser 'ready-p)
             (not *quitting-nyxt-p*))
    (save-session browser)))

(defun note-session-title-change (browser buffer)
  "Write the open buffers to the session file of BROWSER for a new title of BUFFER.
Only the first title change after each change of the URL of BUFFER is written.
Pages that change their titles all the time therefore do not cause writes."
  (bt:with-recursive-lock-held (*session-lock*)
    (let ((saved-url (gethash buffer *session-title-urls*)))
      (unless (and saved-url (quri:uri= saved-url (url buffer)))
        (setf (gethash buffer *session-title-urls*) (url buffer))
        (note-session-change browser)))))

(defun install-session-handlers (browser)
  "Write the open buffers to the session file of BROWSER whenever they change.
The changes are: a buffer is made or deleted, a buffer gets a new URL, a buffer
finishes a load, a buffer gets a new title, or a window shows another buffer.
The open buffers are also written before Nyxt quits."
  (flet ((note (object)
           (declare (ignore object))
           (note-session-change browser)))
    (define-setf-handler browser buffers browser #'note)
    (define-setf-handler document-buffer url browser #'note)
    (define-setf-handler window buffer browser #'note)
    (define-setf-handler network-buffer status browser
      (lambda (buffer)
        (when (eq (slot-value buffer 'status) :finished)
          (note-session-change browser))))
    (define-setf-handler document-buffer title browser
      (lambda (buffer)
        (note-session-title-change browser buffer))))
  (hooks:add-hook (before-exit-hook browser)
                  (make-instance 'hooks:handler
                                 :name 'save-session-before-exit
                                 :fn (lambda () (save-session browser)))))

(defun restore-session (browser)
  "Make a buffer for each entry of the session file of BROWSER.
The buffers do not load their URLs. Each buffer loads its URL the first time it
is shown. See `load-when-shown-p'.
Return the buffer of the entry that has the key :CURRENT. If no entry has it,
return the buffer of the first entry. Return NIL if the file has no entries."
  (let* ((entries (files:content (session-file browser)))
         (current (or (find-if (lambda (entry) (getf entry :current)) entries)
                      (first entries)))
         (current-buffer nil))
    ;; `buffer-list' returns the newest buffer first. The buffers are therefore
    ;; made from the last entry to the first entry.
    (dolist (entry (reverse entries))
      (let ((buffer (make-buffer :url (url (getf entry :url))
                                 :title (getf entry :title)
                                 :load-url-p nil
                                 :load-when-shown-p t)))
        (when (eq entry current)
          (setf current-buffer buffer))))
    current-buffer))

(defun load-when-shown (buffer)
  "Load the URL of BUFFER if `load-when-shown-p' of BUFFER is true.
Set `load-when-shown-p' to false. Nothing is loaded if BUFFER is not
`:unloaded' anymore."
  (when (and (network-buffer-p buffer)
             (load-when-shown-p buffer))
    (setf (load-when-shown-p buffer) nil)
    (when (eq (slot-value buffer 'status) :unloaded)
      (ffi-buffer-load buffer (url buffer)))))
